//! Off-main-thread speculative startup prompt for POSIX TTYs.
//!
//! While Bun evaluates the `main.ts` module graph on the JavaScript main thread,
//! this module renders a bounded two-line prompt (`omp v<version> · <cwd> ·
//! starting session…` + `❯ <draft>`) and polls stdin on a dedicated OS thread.
//! Terminal ownership is bound to a numeric lease token and serialized across
//! start/stop/atexit so early exits and concurrent calls never leak raw mode.

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

/// Result returned when stopping the native speculative prompt.
#[napi(object)]
pub struct NativePrepaintResult {
	/// Editable draft text typed before handoff (excluding deferred raw paste/keys).
	pub text: String,
	/// UTF-16 code-unit caret offset inside `text` at handoff.
	pub cursor_offset: u32,
	/// True when the user pressed Enter on a non-empty, non-deferred draft.
	pub submitted: bool,
	/// Raw terminal bytes starting at the first bracketed-paste delimiter (`\x1b[200~`),
	/// capturing all pastes (including empty or unfinished pastes) and subsequent keys
	/// in exact arrival order for replay through the live TUI stdin decoder.
	pub deferred_raw_input: Option<Buffer>,
}

#[cfg(unix)]
mod imp {
	use std::{
		io::Write,
		os::fd::RawFd,
		sync::{
			Mutex, Once,
			atomic::{AtomicBool, AtomicU32, Ordering},
		},
		thread::{self, JoinHandle},
	};

	use super::NativePrepaintResult;

	struct SavedTermios {
		fd: RawFd,
		termios: libc::termios,
	}

	struct PrepaintSession {
		lease_id: u32,
		stop: std::sync::Arc<AtomicBool>,
		join: Option<JoinHandle<SessionOutcome>>,
		saved: SavedTermios,
	}

	struct SessionOutcome {
		text: String,
		cursor_offset: u32,
		submitted: bool,
		deferred_raw_input: Option<Vec<u8>>,
		aborted_exit_code: Option<i32>,
	}

	static STATE: Mutex<Option<PrepaintSession>> = Mutex::new(None);
	static NEXT_LEASE_ID: AtomicU32 = AtomicU32::new(1);
	static ATEXIT_REGISTERED: Once = Once::new();

	// Dedicated signal/atexit snapshot so an abrupt exit(0) can restore cooked
	// mode even if a lock is held elsewhere.
	static ACTIVE_SAVED: Mutex<Option<SavedTermios>> = Mutex::new(None);

	extern "C" fn prepaint_atexit_restore() {
		if let Ok(mut guard) = ACTIVE_SAVED.try_lock()
			&& let Some(saved) = guard.take()
		{
			// On abnormal/early process exit, restore terminal modes without moving
			// the cursor up or erasing lines that may hold fatal startup diagnostics.
			restore_termios_only(&saved);
		}
	}

	fn write_all_fd(fd: RawFd, mut data: &[u8]) {
		while !data.is_empty() {
			// SAFETY: fd is a valid open file descriptor and data points to valid memory.
			let written = unsafe { libc::write(fd, data.as_ptr().cast::<libc::c_void>(), data.len()) };
			if written <= 0 {
				break;
			}
			data = &data[written as usize..];
		}
	}

	fn restore_termios_only(saved: &SavedTermios) {
		write_all_fd(libc::STDOUT_FILENO, b"\x1b[?2004l\x1b[?25h");
		// SAFETY: saved.termios was captured by tcgetattr on saved.fd.
		unsafe {
			let _ = libc::tcsetattr(saved.fd, libc::TCSANOW, &saved.termios);
		}
	}

	fn clear_prompt_keep_raw() {
		// Clear the two owned rows and show cursor while keeping raw mode and
		// bracketed paste active across the handoff into the live TUI reader.
		write_all_fd(libc::STDOUT_FILENO, b"\r\x1b[2K\x1b[1A\r\x1b[2K\x1b[?25h");
	}

	fn restore_termios_and_clear(saved: &SavedTermios) {
		// Disable bracketed paste, clear the two owned rows, show cursor.
		write_all_fd(
			libc::STDOUT_FILENO,
			b"\x1b[?2004l\r\x1b[2K\x1b[1A\r\x1b[2K\x1b[?25h",
		);
		// SAFETY: saved.termios was captured by tcgetattr on saved.fd.
		unsafe {
			let _ = libc::tcsetattr(saved.fd, libc::TCSANOW, &saved.termios);
		}
	}

	pub fn restore_saved_termios() {
		if let Ok(saved_guard) = ACTIVE_SAVED.lock()
			&& let Some(saved) = saved_guard.as_ref()
		{
			// Restore only the saved OS termios (without touching cursor/paste
			// escape sequences already managed by the TUI driver), keeping the
			// snapshot armed so repeated suspend/resume cycles and final exit
			// all restore the true original canonical baseline.
			// SAFETY: saved.termios was captured by tcgetattr on saved.fd.
			unsafe {
				let _ = libc::tcsetattr(saved.fd, libc::TCSANOW, &saved.termios);
			}
		}
	}

	fn terminal_cols() -> usize {
		// SAFETY: zero-initialized winsize populated by TIOCGWINSZ ioctl.
		unsafe {
			let mut ws: libc::winsize = std::mem::zeroed();
			if libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut ws) == 0 && ws.ws_col >= 12 {
				return usize::from(ws.ws_col);
			}
		}
		80
	}

	/// Display width in terminal cells for a single Unicode scalar.
	/// Handles combining marks (0 cells) and East Asian Wide / Emoji ranges (2 cells).
	fn char_display_width(ch: char) -> usize {
		let cp = ch as u32;
		if ch.is_control() || cp == 0x200B || cp == 0x200C || cp == 0x200D || cp == 0xFEFF {
			return 0;
		}
		// Combining diacritical marks & variation selectors.
		if matches!(
			cp,
			0x0300..=0x036F
				| 0x1AB0..=0x1AFF
				| 0x1DC0..=0x1DFF
				| 0x20D0..=0x20FF
				| 0xFE00..=0xFE0F
				| 0xFE20..=0xFE2F
				| 0xE0100..=0xE01EF
		) {
			return 0;
		}
		// East Asian Wide, Fullwidth, Hangul, CJK, and common Emoji blocks.
		if matches!(
			cp,
			0x1100..=0x115F
				| 0x2329..=0x232A
				| 0x2E80..=0x303E
				| 0x3040..=0xA4CF
				| 0xAC00..=0xD7A3
				| 0xF900..=0xFAFF
				| 0xFE10..=0xFE19
				| 0xFE30..=0xFE6F
				| 0xFF00..=0xFF60
				| 0xFFE0..=0xFFE6
				| 0x1F300..=0x1FAFF
				| 0x20000..=0x3FFFD
		) {
			return 2;
		}
		1
	}

	fn str_display_width(s: &str) -> usize {
		s.chars().map(char_display_width).sum()
	}

	/// Truncate `s` so its total display width does not exceed `max_cells`.
	fn truncate_to_cells(s: &str, max_cells: usize) -> String {
		let mut out = String::new();
		let mut used = 0;
		for ch in s.chars() {
			let w = char_display_width(ch);
			if used + w > max_cells {
				break;
			}
			out.push(ch);
			used += w;
		}
		out
	}

	/// Strip control characters (C0, DEL, C1) so untrusted strings such as cwd
	/// can never emit terminal escape sequences or move the cursor.
	fn sanitize_terminal_text(raw: &str) -> String {
		let mut out = String::with_capacity(raw.len());
		let mut chars = raw.chars().peekable();
		while let Some(ch) = chars.next() {
			if ch == '\x1b' {
				// Skip CSI (`ESC [ ... final`) or OSC (`ESC ] ... BEL/ST`) payload if present.
				match chars.peek().copied() {
					Some('[') => {
						chars.next();
						for c in chars.by_ref() {
							if ('@'..='~').contains(&c) {
								break;
							}
						}
					},
					Some(']') => {
						chars.next();
						while let Some(c) = chars.next() {
							if c == '\x07' {
								break;
							}
							if c == '\x1b' && chars.peek() == Some(&'\\') {
								chars.next();
								break;
							}
						}
					},
					_ => {},
				}
				continue;
			}
			if ch.is_control() {
				out.push(' ');
			} else {
				out.push(ch);
			}
		}
		out
	}

	fn shorten_cwd(cwd: &str) -> String {
		let abbreviated = if let Ok(home) = std::env::var("HOME")
			&& !home.is_empty()
		{
			if cwd == home {
				"~".to_string()
			} else if let Some(rest) = cwd.strip_prefix(&home)
				&& rest.starts_with('/')
			{
				format!("~{rest}")
			} else {
				cwd.to_string()
			}
		} else {
			cwd.to_string()
		};
		sanitize_terminal_text(&abbreviated)
	}

	struct EditorState {
		buf: Vec<char>,
		cursor: usize,
		submitted: bool,
		in_paste: bool,
		deferring: bool,
		deferred_raw: Vec<u8>,
	}

	impl EditorState {
		const fn new() -> Self {
			Self {
				buf: Vec::new(),
				cursor: 0,
				submitted: false,
				in_paste: false,
				deferring: false,
				deferred_raw: Vec::new(),
			}
		}

		fn has_any_input(&self) -> bool {
			!self.buf.is_empty() || !self.deferred_raw.is_empty()
		}

		fn clear_all(&mut self) {
			self.buf.clear();
			self.cursor = 0;
			self.submitted = false;
			self.in_paste = false;
			self.deferring = false;
			self.deferred_raw.clear();
		}

		fn cursor_utf16_offset(&self) -> u32 {
			self.buf[..self.cursor]
				.iter()
				.map(|ch| ch.len_utf16())
				.sum::<usize>() as u32
		}

		fn render_line(&self, out: &mut Vec<u8>, cols: usize) {
			// Prompt prefix `❯ ` occupies 2 cells; leave 1 cell slack to avoid auto-wrap.
			let max_draft_cells = cols.saturating_sub(3).max(4);
			out.extend_from_slice(b"\r\x1b[2K\x1b[36m\xe2\x9d\xaf\x1b[0m ");

			if self.deferring {
				let notice = truncate_to_cells("[pasted input queued for handoff…]", max_draft_cells);
				out.extend_from_slice(b"\x1b[2m");
				out.extend_from_slice(notice.as_bytes());
				out.extend_from_slice(b"\x1b[0m");
				return;
			}

			// Compute a horizontal window containing `self.cursor` whose width <= max_draft_cells.
			let mut start = 0usize;
			let mut cursor_cells = 0usize;
			for &ch in &self.buf[..self.cursor] {
				cursor_cells += char_display_width(ch);
			}
			while start < self.cursor && cursor_cells > max_draft_cells {
				cursor_cells = cursor_cells.saturating_sub(char_display_width(self.buf[start]));
				start += 1;
			}

			let mut used_cells = 0usize;
			let mut end = start;
			while end < self.buf.len() {
				let w = char_display_width(self.buf[end]);
				if used_cells + w > max_draft_cells {
					break;
				}
				used_cells += w;
				end += 1;
			}

			for &ch in &self.buf[start..end] {
				let mut enc = [0u8; 4];
				out.extend_from_slice(ch.encode_utf8(&mut enc).as_bytes());
			}
			if self.submitted {
				let suffix = " (queued…)";
				if used_cells + str_display_width(suffix) <= max_draft_cells {
					out.extend_from_slice(b"\x1b[2m (queued\xe2\x80\xa6)\x1b[0m");
				}
			}
			// Position cursor at exact measured terminal cell column (1-based).
			let target_col = 3 + cursor_cells;
			let _ = write!(out, "\x1b[{target_col}G");
		}
	}

	fn paint_initial(version: &str, cwd: &str) {
		let cols = terminal_cols();
		let clean_version = sanitize_terminal_text(version);
		let banner_text = truncate_to_cells(
			&format!("omp v{clean_version} · {} · starting session…", shorten_cwd(cwd)),
			cols.saturating_sub(1).max(8),
		);
		let mut out = Vec::with_capacity(256);
		// Enable bracketed paste and render the bounded 2-line prompt.
		out.extend_from_slice(b"\x1b[?2004h\r\x1b[2K\x1b[2m");
		out.extend_from_slice(banner_text.as_bytes());
		out.extend_from_slice(b"\x1b[0m\r\n\r\x1b[2K\x1b[36m\xe2\x9d\xaf\x1b[0m ");
		write_all_fd(libc::STDOUT_FILENO, &out);
	}

	fn run_reader_loop(stop: std::sync::Arc<AtomicBool>) -> SessionOutcome {
		let mut ed = EditorState::new();
		let mut raw_buf = [0u8; 512];
		let mut pending_bytes: Vec<u8> = Vec::new();
		let mut out_buf: Vec<u8> = Vec::with_capacity(256);

		while !stop.load(Ordering::Relaxed) {
			let mut pfd = libc::pollfd { fd: libc::STDIN_FILENO, events: libc::POLLIN, revents: 0 };
			// SAFETY: pfd points to a valid pollfd on the stack.
			let ready = unsafe { libc::poll(&mut pfd, 1, 25) };
			if ready < 0 {
				let err = std::io::Error::last_os_error();
				if err.raw_os_error() == Some(libc::EINTR) {
					continue;
				}
				break;
			}
			if ready == 0 {
				continue;
			}
			if (pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)) != 0
				&& (pfd.revents & libc::POLLIN) == 0
			{
				break;
			}
			// SAFETY: raw_buf is valid writable memory.
			let n = unsafe {
				libc::read(
					libc::STDIN_FILENO,
					raw_buf.as_mut_ptr().cast::<libc::c_void>(),
					raw_buf.len(),
				)
			};
			if n <= 0 {
				break;
			}
			pending_bytes.extend_from_slice(&raw_buf[..n as usize]);

			let mut dirty = false;
			let mut idx = 0usize;
			while idx < pending_bytes.len() {
				// Inside a bracketed paste: preserve every byte verbatim (including
				// `\x1b[201~`) so the live TUI stdin decoder replays the exact paste.
				if ed.in_paste {
					let slice = &pending_bytes[idx..];
					if let Some(pos) = find_subslice(slice, b"\x1b[201~") {
						ed.deferred_raw.extend_from_slice(&slice[..pos + 6]);
						idx += pos + 6;
						ed.in_paste = false;
						dirty = true;
						continue;
					}
					// Keep up to 5 trailing bytes in case `\x1b[201~` is split across reads;
					// any remaining bytes are flushed verbatim into `deferred_raw` on stop.
					let safe_len = slice.len().saturating_sub(5);
					if safe_len > 0 {
						ed.deferred_raw.extend_from_slice(&slice[..safe_len]);
						idx += safe_len;
					}
					break;
				}

				let b = pending_bytes[idx];

				// Check for bracketed paste start `\x1b[200~`.
				if b == 0x1b {
					let rem = &pending_bytes[idx..];
					if rem.starts_with(b"\x1b[200~") {
						ed.in_paste = true;
						ed.deferring = true;
						ed.submitted = false;
						ed.deferred_raw.extend_from_slice(b"\x1b[200~");
						idx += 6;
						dirty = true;
						continue;
					}
					if b"\x1b[200~".starts_with(rem) {
						// Incomplete prefix; wait for next read.
						break;
					}
				}

				// Ctrl+C always clears draft/deferred or aborts (130), even when deferring.
				if b == 0x03 {
					idx += 1;
					if ed.has_any_input() {
						ed.clear_all();
						dirty = true;
						continue;
					}
					return SessionOutcome {
						text: String::new(),
						cursor_offset: 0,
						submitted: false,
						deferred_raw_input: None,
						aborted_exit_code: Some(130),
					};
				}

				// Ctrl+D exits (0) when empty, even when deferring.
				if b == 0x04 && !ed.has_any_input() {
					return SessionOutcome {
						text: String::new(),
						cursor_offset: 0,
						submitted: false,
						deferred_raw_input: None,
						aborted_exit_code: Some(0),
					};
				}

				// Once a bracketed paste occurred, defer all subsequent raw bytes verbatim
				// in arrival order to the live TUI stdin decoder.
				if ed.deferring {
					ed.deferred_raw.push(b);
					idx += 1;
					continue;
				}

				if b == 0x1b {
					if idx + 1 >= pending_bytes.len() {
						// Lone ESC or split sequence; consume if only ESC.
						idx += 1;
						continue;
					}
					let next = pending_bytes[idx + 1];
					if next == b'[' {
						let mut j = idx + 2;
						while j < pending_bytes.len() && !(0x40..=0x7E).contains(&pending_bytes[j]) {
							j += 1;
						}
						if j >= pending_bytes.len() {
							// Incomplete CSI sequence; wait for more bytes.
							break;
						}
						let final_b = pending_bytes[j];
						let params = &pending_bytes[idx + 2..j];
						match final_b {
							b'D' if ed.cursor > 0 => {
								ed.cursor -= 1;
								dirty = true;
							},
							b'C' if ed.cursor < ed.buf.len() => {
								ed.cursor += 1;
								dirty = true;
							},
							b'H' => {
								ed.cursor = 0;
								dirty = true;
							},
							b'F' => {
								ed.cursor = ed.buf.len();
								dirty = true;
							},
							b'~' if params == b"3" && ed.cursor < ed.buf.len() => {
								ed.buf.remove(ed.cursor);
								ed.submitted = false;
								dirty = true;
							},
							b'~' if params == b"1" || params == b"7" => {
								ed.cursor = 0;
								dirty = true;
							},
							b'~' if params == b"4" || params == b"8" => {
								ed.cursor = ed.buf.len();
								dirty = true;
							},
							_ => {},
						}
						idx = j + 1;
						continue;
					}
					if next == b'O' && idx + 2 < pending_bytes.len() {
						match pending_bytes[idx + 2] {
							b'H' => {
								ed.cursor = 0;
								dirty = true;
							},
							b'F' => {
								ed.cursor = ed.buf.len();
								dirty = true;
							},
							_ => {},
						}
						idx += 3;
						continue;
					}
					idx += 2;
					continue;
				}

				match b {
					0x04 => {
						// Ctrl+D with non-empty draft: forward delete.
						if ed.cursor < ed.buf.len() {
							ed.buf.remove(ed.cursor);
							ed.submitted = false;
							dirty = true;
						}
						idx += 1;
					},
					b'\r' | b'\n' => {
						if !ed.buf.is_empty() {
							ed.submitted = true;
							dirty = true;
						}
						idx += 1;
					},
					0x7f | 0x08 => {
						if ed.cursor > 0 {
							ed.cursor -= 1;
							ed.buf.remove(ed.cursor);
							ed.submitted = false;
							dirty = true;
						}
						idx += 1;
					},
					0x01 => {
						ed.cursor = 0;
						dirty = true;
						idx += 1;
					},
					0x05 => {
						ed.cursor = ed.buf.len();
						dirty = true;
						idx += 1;
					},
					0x15 => {
						if ed.cursor > 0 {
							ed.buf.drain(..ed.cursor);
							ed.cursor = 0;
							ed.submitted = false;
							dirty = true;
						}
						idx += 1;
					},
					0x0b => {
						if ed.cursor < ed.buf.len() {
							ed.buf.truncate(ed.cursor);
							ed.submitted = false;
							dirty = true;
						}
						idx += 1;
					},
					0x17 => {
						let mut new_cur = ed.cursor;
						while new_cur > 0 && ed.buf[new_cur - 1].is_whitespace() {
							new_cur -= 1;
						}
						while new_cur > 0 && !ed.buf[new_cur - 1].is_whitespace() {
							new_cur -= 1;
						}
						if new_cur != ed.cursor {
							ed.buf.drain(new_cur..ed.cursor);
							ed.cursor = new_cur;
							ed.submitted = false;
							dirty = true;
						}
						idx += 1;
					},
					b if b >= 0x20 && b < 0x7f => {
						ed.buf.insert(ed.cursor, b as char);
						ed.cursor += 1;
						ed.submitted = false;
						dirty = true;
						idx += 1;
					},
					b if b >= 0x80 => {
						let rem = &pending_bytes[idx..];
						match std::str::from_utf8(rem) {
							Ok(s) => {
								if let Some(ch) = s.chars().next() {
									if !ch.is_control() {
										ed.buf.insert(ed.cursor, ch);
										ed.cursor += 1;
										ed.submitted = false;
										dirty = true;
									}
									idx += ch.len_utf8();
								} else {
									idx += 1;
								}
							},
							Err(e) => {
								if e.valid_up_to() > 0 {
									// Consume only the next single Unicode scalar so any following
									// ASCII control bytes (e.g. Backspace, Enter) are dispatched
									// normally on the next iteration.
									if let Ok(valid) = std::str::from_utf8(&rem[..e.valid_up_to()])
										&& let Some(ch) = valid.chars().next()
									{
										if !ch.is_control() {
											ed.buf.insert(ed.cursor, ch);
											ed.cursor += 1;
											ed.submitted = false;
											dirty = true;
										}
										idx += ch.len_utf8();
									} else {
										idx += 1;
									}
								} else if e.error_len().is_none() {
									// Incomplete UTF-8 sequence at end of buffer; wait for next read.
									break;
								} else {
									idx += e.error_len().unwrap_or(1);
								}
							},
						}
					},
					_ => {
						idx += 1;
					},
				}
			}

			if idx > 0 {
				pending_bytes.drain(..idx);
			}

			if dirty {
				out_buf.clear();
				ed.render_line(&mut out_buf, terminal_cols());
				write_all_fd(libc::STDOUT_FILENO, &out_buf);
			}
		}

		// Always preserve any buffered trailing bytes (split UTF-8 scalars, incomplete
		// CSI/paste openers, or an unfinished bracketed paste) so handoff never drops input.
		if !pending_bytes.is_empty() {
			ed.deferred_raw.extend_from_slice(&pending_bytes);
		}
		let deferred_raw_input = if ed.deferred_raw.is_empty() {
			None
		} else {
			Some(ed.deferred_raw)
		};
		let cursor_offset = ed.cursor_utf16_offset();

		SessionOutcome {
			text: ed.buf.into_iter().collect(),
			cursor_offset,
			submitted: ed.submitted && !ed.deferring,
			deferred_raw_input,
			aborted_exit_code: None,
		}
	}

	fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
		if needle.is_empty() || haystack.len() < needle.len() {
			return None;
		}
		haystack.windows(needle.len()).position(|w| w == needle)
	}

	pub fn start(version: String, cwd: String) -> u32 {
		// SAFETY: isatty on standard file descriptors is always safe.
		unsafe {
			if libc::isatty(libc::STDIN_FILENO) != 1 || libc::isatty(libc::STDOUT_FILENO) != 1 {
				return 0;
			}
		}

		let Ok(mut guard) = STATE.lock() else {
			return 0;
		};
		if guard.is_some() {
			return 0;
		}

		// SAFETY: tcgetattr/tcsetattr on verified TTY fd.
		let orig = unsafe {
			let mut t: libc::termios = std::mem::zeroed();
			if libc::tcgetattr(libc::STDIN_FILENO, &mut t) != 0 {
				return 0;
			}
			let mut raw = t;
			libc::cfmakeraw(&mut raw);
			raw.c_oflag |= libc::OPOST | libc::ONLCR;
			if libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw) != 0 {
				return 0;
			}
			t
		};

		ATEXIT_REGISTERED.call_once(|| {
			// SAFETY: prepaint_atexit_restore is a valid extern "C" fn with no unwinding.
			unsafe {
				libc::atexit(prepaint_atexit_restore);
			}
		});
		if let Ok(mut saved_guard) = ACTIVE_SAVED.lock() {
			*saved_guard = Some(SavedTermios { fd: libc::STDIN_FILENO, termios: orig });
		}

		paint_initial(&version, &cwd);

		let mut lease_id = NEXT_LEASE_ID.fetch_add(1, Ordering::Relaxed);
		if lease_id == 0 {
			lease_id = NEXT_LEASE_ID.fetch_add(1, Ordering::Relaxed);
		}
		let stop = std::sync::Arc::new(AtomicBool::new(false));
		let stop_thread = std::sync::Arc::clone(&stop);
		let saved_for_abort = SavedTermios { fd: libc::STDIN_FILENO, termios: orig };

		let join = match thread::Builder::new().name("omp-prepaint".to_string()).spawn(move || {
			let outcome = run_reader_loop(stop_thread);
			if let Some(code) = outcome.aborted_exit_code {
				if let Ok(mut saved_guard) = ACTIVE_SAVED.lock() {
					saved_guard.take();
				}
				restore_termios_and_clear(&saved_for_abort);
				// SAFETY: terminal has been restored before exiting with standard status.
				unsafe {
					libc::_exit(code);
				}
			}
			outcome
		}) {
			Ok(handle) => handle,
			Err(_) => {
				if let Ok(mut saved_guard) = ACTIVE_SAVED.lock() {
					saved_guard.take();
				}
				restore_termios_and_clear(&SavedTermios { fd: libc::STDIN_FILENO, termios: orig });
				return 0;
			},
		};

		*guard = Some(PrepaintSession {
			lease_id,
			stop,
			join: Some(join),
			saved: SavedTermios { fd: libc::STDIN_FILENO, termios: orig },
		});
		lease_id
	}

	/// Stop the active native prepaint session. When `lease_id` is `Some(id)`,
	/// only stops the session if the active lease matches `id` so unrelated
	/// callers cannot steal another launch's terminal ownership or draft.
	/// When `keep_raw` is `true`, clears the two prompt rows while leaving stdin
	/// in raw mode (with `ACTIVE_SAVED` still armed for `restore_saved_termios`
	/// and `atexit`) so an in-flight paste never hits cooked-mode line discipline
	/// before the live TUI takes over.
	pub fn stop(lease_id: Option<u32>, keep_raw: bool) -> Option<NativePrepaintResult> {
		let Ok(mut guard) = STATE.lock() else {
			return None;
		};
		if let Some(expected) = lease_id {
			match guard.as_ref() {
				Some(active) if active.lease_id == expected => {},
				_ => return None,
			}
		}
		let mut session = guard.take()?;
		session.stop.store(true, Ordering::Relaxed);
		let outcome = session.join.take().and_then(|h| h.join().ok());
		if keep_raw {
			clear_prompt_keep_raw();
		} else {
			if let Ok(mut saved_guard) = ACTIVE_SAVED.lock() {
				saved_guard.take();
			}
			restore_termios_and_clear(&session.saved);
		}
		drop(guard);

		let outcome = outcome?;
		Some(NativePrepaintResult {
			text: outcome.text,
			cursor_offset: outcome.cursor_offset,
			submitted: outcome.submitted,
			deferred_raw_input: outcome.deferred_raw_input.map(Into::into),
		})
	}

	#[cfg(test)]
	pub(super) fn sanitize_terminal_text_for_test(raw: &str) -> String {
		sanitize_terminal_text(raw)
	}

	#[cfg(test)]
	pub(super) fn char_display_width_for_test(ch: char) -> usize {
		char_display_width(ch)
	}

	#[cfg(test)]
	pub(super) fn truncate_to_cells_for_test(s: &str, max_cells: usize) -> String {
		truncate_to_cells(s, max_cells)
	}
}

#[cfg(not(unix))]
mod imp {
	use super::NativePrepaintResult;

	pub fn start(_version: String, _cwd: String) -> u32 {
		0
	}

	pub fn stop(_lease_id: Option<u32>, _keep_raw: bool) -> Option<NativePrepaintResult> {
		None
	}

	pub fn restore_saved_termios() {}
}

/// Start the native off-main-thread speculative startup prompt on POSIX TTYs.
/// Returns a non-zero lease id when started, or `0` when skipped/unavailable.
#[napi]
pub fn start_native_prepaint(version: String, cwd: String) -> u32 {
	imp::start(version, cwd)
}

/// Stop the native speculative prompt (if owned by `lease_id`, or unconditionally
/// when `lease_id` is omitted), clear the two-line prompt, optionally keep raw
/// mode active for an immediate TUI handoff, and return any captured draft or
/// deferred raw input.
#[napi]
pub fn stop_native_prepaint(lease_id: Option<u32>, keep_raw: Option<bool>) -> Option<NativePrepaintResult> {
	imp::stop(lease_id, keep_raw.unwrap_or(false))
}

/// Restore the original cooked termios saved before `start_native_prepaint`
/// when `stop_native_prepaint(..., true)` kept raw mode across a TUI handoff.
#[napi]
pub fn restore_native_prepaint_termios() {
	imp::restore_saved_termios();
}

#[cfg(all(test, unix))]
mod tests {
	use super::imp::*;

	#[test]
	fn sanitizes_escape_and_control_characters_in_cwd() {
		let dirty = "/tmp/foo\x1b[31mbar\x1b]0;evil\x07\nbaz\x7f";
		let clean = sanitize_terminal_text_for_test(dirty);
		assert!(!clean.contains('\x1b'));
		assert!(!clean.contains('\x07'));
		assert!(!clean.contains('\n'));
		assert!(!clean.contains('\x7f'));
		assert!(clean.contains("foo"));
		assert!(clean.contains("bar"));
		assert!(clean.contains("baz"));
	}

	#[test]
	fn measures_wide_cells_and_clamps_narrow_viewport() {
		assert_eq!(char_display_width_for_test('a'), 1);
		assert_eq!(char_display_width_for_test('中'), 2);
		assert_eq!(char_display_width_for_test('\u{0301}'), 0);
		let clamped = truncate_to_cells_for_test("中中中中中", 5);
		assert_eq!(clamped, "中中");
	}
}
