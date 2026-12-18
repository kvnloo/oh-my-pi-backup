//! Cross-platform bounded regular-file read and no-follow write primitives.
//!
//! Enforces `O_NOFOLLOW | O_NONBLOCK` on Unix and
//! `FILE_FLAG_OPEN_REPARSE_POINT` with reparse-point rejection on Windows,
//! preventing symlink/junction TOCTOU and FIFO/device hangs.

use std::{
	fmt,
	fs::{self, OpenOptions},
	io::{self, Read, Write},
	path::Path,
	result,
};

use napi::{
	Error, Result,
	bindgen_prelude::{AsyncTask, Buffer, Uint8Array},
};
use napi_derive::napi;

use crate::task;

#[derive(Debug)]
enum OpenNoFollowError {
	Symlink(io::Error),
	Io(io::Error),
}

impl fmt::Display for OpenNoFollowError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::Symlink(e) | Self::Io(e) => e.fmt(f),
		}
	}
}

#[cfg(unix)]
fn open_no_follow(
	path: &Path,
	opts: &mut OpenOptions,
	_for_read: bool,
) -> result::Result<(fs::File, fs::Metadata), OpenNoFollowError> {
	use std::os::unix::fs::OpenOptionsExt;
	let file = opts
		.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
		.open(path)
		.map_err(|e| {
			if e.raw_os_error() == Some(libc::ELOOP) {
				OpenNoFollowError::Symlink(e)
			} else {
				OpenNoFollowError::Io(e)
			}
		})?;
	let meta = file.metadata().map_err(OpenNoFollowError::Io)?;
	Ok((file, meta))
}

#[cfg(windows)]
fn open_no_follow(
	path: &Path,
	opts: &mut OpenOptions,
	for_read: bool,
) -> result::Result<(fs::File, fs::Metadata), OpenNoFollowError> {
	use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

	use windows_sys::Win32::Storage::FileSystem::{
		FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
	};
	let mut flags = FILE_FLAG_OPEN_REPARSE_POINT;
	if for_read {
		// Directories and directory junctions require BACKUP_SEMANTICS to open
		// a handle on Windows for `metadata()` classification.
		flags |= FILE_FLAG_BACKUP_SEMANTICS;
	}
	let file = opts
		.custom_flags(flags)
		.open(path)
		.map_err(OpenNoFollowError::Io)?;
	let meta = file.metadata().map_err(OpenNoFollowError::Io)?;
	if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		return Err(OpenNoFollowError::Symlink(io::Error::new(
			io::ErrorKind::InvalidInput,
			"target is a symlink or reparse point",
		)));
	}
	Ok((file, meta))
}

fn ensure_parent_dir(path: &Path) -> io::Result<()> {
	if let Some(parent) = path.parent()
		&& !parent.as_os_str().is_empty()
	{
		#[cfg(unix)]
		{
			use std::os::unix::fs::DirBuilderExt;
			fs::DirBuilder::new()
				.recursive(true)
				.mode(0o700)
				.create(parent)?;
		}
		#[cfg(not(unix))]
		{
			fs::create_dir_all(parent)?;
		}
	}
	Ok(())
}

/// Classification of a bounded file read.
#[napi(string_enum)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoundedFileReadStatus {
	#[napi(value = "ok")]
	Ok,
	#[napi(value = "too-large")]
	TooLarge,
	#[napi(value = "symlink")]
	Symlink,
	#[napi(value = "directory")]
	Directory,
	#[napi(value = "not-regular")]
	NotRegular,
}

/// Result of a bounded, no-follow file read.
#[napi(object)]
pub struct BoundedFileReadOutcome {
	/// Whether the read succeeded or why it was rejected.
	pub status: BoundedFileReadStatus,
	/// File contents; present only when `status` is `ok`.
	pub data:   Option<Buffer>,
}

const fn rejected(status: BoundedFileReadStatus) -> BoundedFileReadOutcome {
	BoundedFileReadOutcome { status, data: None }
}

fn read_bounded_inner(path: &str, max_bytes: u32) -> Result<BoundedFileReadOutcome> {
	let mut opts = OpenOptions::new();
	opts.read(true);
	let (file, meta) = match open_no_follow(Path::new(path), &mut opts, true) {
		Ok(res) => res,
		Err(OpenNoFollowError::Symlink(_)) => return Ok(rejected(BoundedFileReadStatus::Symlink)),
		Err(OpenNoFollowError::Io(e)) => {
			return Err(Error::from_reason(format!("Cannot read {path}: {e}")));
		},
	};
	if meta.is_dir() {
		return Ok(rejected(BoundedFileReadStatus::Directory));
	}
	if !meta.is_file() {
		return Ok(rejected(BoundedFileReadStatus::NotRegular));
	}
	if meta.len() > u64::from(max_bytes) {
		return Ok(rejected(BoundedFileReadStatus::TooLarge));
	}
	// Read one byte past the limit so a file that grew after `stat` is still
	// caught.
	let cap = (max_bytes as usize).saturating_add(1);
	let mut buf = Vec::with_capacity(cap.min((meta.len() as usize).saturating_add(1)));
	file
		.take(u64::from(max_bytes) + 1)
		.read_to_end(&mut buf)
		.map_err(|e| Error::from_reason(format!("Cannot read {path}: {e}")))?;
	if buf.len() > max_bytes as usize {
		return Ok(rejected(BoundedFileReadStatus::TooLarge));
	}
	Ok(BoundedFileReadOutcome { status: BoundedFileReadStatus::Ok, data: Some(Buffer::from(buf)) })
}

/// Single-pass no-follow open + stat + bounded read. Eliminates `lstat` TOCTOU
/// windows by classifying `symlink`, `directory`, `not-regular`, `too-large`,
/// or `ok` from the opened descriptor itself.
#[napi(js_name = "readBoundedFileChecked", ts_return_type = "Promise<BoundedFileReadOutcome>")]
pub fn read_bounded_file_checked(
	path: String,
	max_bytes: u32,
) -> AsyncTask<task::Blocking<BoundedFileReadOutcome>> {
	task::blocking("bounded_fs.read_checked", (), move |_| read_bounded_inner(&path, max_bytes))
}

/// Safely write a regular file without following symlinks/reparse points,
/// creating parent directories (`0o700`) and file (`0o600`) on Unix.
#[napi(js_name = "writeLocalFileNoFollow", ts_return_type = "Promise<void>")]
pub fn write_local_file_no_follow(path: String, data: Uint8Array) -> AsyncTask<task::Blocking<()>> {
	let payload = data.to_vec();
	task::blocking("bounded_fs.write", (), move |_| -> Result<()> {
		let target = Path::new(&path);
		ensure_parent_dir(target)
			.map_err(|e| Error::from_reason(format!("Cannot write {path}: {e}")))?;
		let mut opts = OpenOptions::new();
		opts.write(true).create(true);
		#[cfg(unix)]
		{
			use std::os::unix::fs::OpenOptionsExt;
			opts.mode(0o600);
		}
		let (mut file, meta) = open_no_follow(target, &mut opts, false)
			.map_err(|e| Error::from_reason(format!("Cannot write {path}: {e}")))?;
		if !meta.is_file() {
			return Err(Error::from_reason(format!(
				"Cannot write {path}: target is not a regular file"
			)));
		}
		file
			.set_len(0)
			.map_err(|e| Error::from_reason(format!("Cannot truncate {path}: {e}")))?;
		file
			.write_all(&payload)
			.map_err(|e| Error::from_reason(format!("Cannot write {path}: {e}")))?;
		Ok(())
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn bounded_read_and_no_follow_write_enforce_limits_and_reject_symlinks() {
		let dir = tempfile::tempdir().unwrap();
		let file_path = dir.path().join("nested/data.txt");

		// Write via open_no_follow (creates parent dir + file)
		ensure_parent_dir(&file_path).unwrap();
		let mut write_opts = OpenOptions::new();
		write_opts.write(true).create(true);
		let (mut w, _) = open_no_follow(&file_path, &mut write_opts, false).unwrap();
		w.write_all(b"hello world").unwrap();
		drop(w);

		// Read within limit succeeds
		let mut read_opts = OpenOptions::new();
		read_opts.read(true);
		let (mut r, _) = open_no_follow(&file_path, &mut read_opts, true).unwrap();
		let mut out = Vec::new();
		r.read_to_end(&mut out).unwrap();
		assert_eq!(out, b"hello world");

		// Directory opens for classification on read
		assert_eq!(
			read_bounded_inner(&dir.path().to_string_lossy(), 1024)
				.unwrap()
				.status,
			BoundedFileReadStatus::Directory
		);

		// Bounded read returns data within the limit and rejects oversize files
		let ok = read_bounded_inner(&file_path.to_string_lossy(), 11).unwrap();
		assert_eq!(ok.status, BoundedFileReadStatus::Ok);
		assert_eq!(ok.data.as_deref(), Some(b"hello world".as_slice()));
		assert_eq!(
			read_bounded_inner(&file_path.to_string_lossy(), 10)
				.unwrap()
				.status,
			BoundedFileReadStatus::TooLarge
		);

		// Symlink must be rejected on both read and write
		#[cfg(unix)]
		{
			let link_path = dir.path().join("link.txt");
			std::os::unix::fs::symlink(&file_path, &link_path).unwrap();
			assert!(matches!(
				open_no_follow(&link_path, &mut read_opts, true),
				Err(OpenNoFollowError::Symlink(_))
			));
			assert!(matches!(
				open_no_follow(&link_path, &mut write_opts, false),
				Err(OpenNoFollowError::Symlink(_))
			));
		}
	}
}
