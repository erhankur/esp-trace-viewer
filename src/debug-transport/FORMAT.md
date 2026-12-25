<!-- SPDX-License-Identifier: MIT OR Apache-2.0 -->

# OpenOCD USB/JTAG transport capture format

Version 0.1, draft. This file is the authoritative description of the format. OpenOCD writes it, ESP Trace Viewer reads it.

A capture records what the OpenOCD host saw at its USB calls to an `esp_usb_jtag` adapter. It holds bytes, lengths, results and host times. It does not hold bus timing, TCK edges or the time a target changed state.

Payloads can contain firmware and memory contents. Treat a capture as private unless it is marked synthetic or has been reviewed.

## Conventions

- Integers are little-endian. `i32` and `i64` are two's complement.
- Offsets and lengths are in bytes.
- Times are `u64` nanoseconds on one monotonic host clock with an arbitrary origin, unless stated otherwise.
- Writers set reserved fields and unassigned flag bits to zero. Readers ignore them.
- The suggested file extension is `.oujt`. Readers identify a capture by its magic, never by its name.

## File header

16 bytes.

| Offset | Type | Field |
| --- | --- | --- |
| 0 | 8 bytes | Magic, `89 4F 55 4A 54 0D 0A 1A` |
| 8 | u16 | Major version, `0` |
| 10 | u16 | Minor version, `1` |
| 12 | u32 | Flags |

| Flag bit | Name | Meaning |
| --- | --- | --- |
| 0 | `METADATA_ONLY` | No TRANSFER record carries a payload |
| 1 | `SYNTHETIC` | Generated data, not a recording |
| 2 | `RING` | Reserved for a later mode that overwrites old records. Version 0.1 writers leave it clear and version 0.1 readers refuse a file that sets it |

A reader refuses an unknown major version. It opens a newer minor version and follows the rules under [Compatibility](#compatibility).

## Record header

Every record starts with 16 bytes, at a file offset that is a multiple of 8.

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u16 | Record type |
| 2 | u16 | Reserved |
| 4 | u32 | `body_length`, excluding this header and the padding |
| 8 | u32 | `sequence` |
| 12 | u32 | Reserved |

The body follows. Zero bytes pad the record, so the next one starts `align8(16 + body_length)` bytes after this one.

`sequence` starts at 0 and rises by one for every record the writer tried to store, including those it lost.

| Type | Name | Body length |
| --- | --- | --- |
| 1 | SESSION | 8 + text |
| 2 | CHAIN | 16 + entries |
| 3 | TRANSFER | 64 + payload |
| 4 | CLOCK_PAIR | 24 |
| 5 | MARK | 8 + text |
| 6 | DISCONTINUITY | 16 |
| 7 | END | 48 |

## SESSION

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u64 | Time |
| 8 | UTF-8 | `key=value` lines, each ending in `\n` |

Keys use `a-z`, `0-9` and `_`. A value runs to the end of its line. The value `unknown` means the writer did not know it. Readers keep unknown keys and show them unchanged.

| Key | Value |
| --- | --- |
| `producer` | Name and version of the writer |
| `clock` | Clock source, for example `clock_monotonic_raw`, `clock_monotonic` or `qpc` |
| `clock_resolution_ns` | Smallest non-zero step the writer observed |
| `adapter` | Driver name, `esp_usb_jtag` |
| `base_speed_khz` | Adapter base clock |
| `divisor` | TCK divisor at this time |

The first record of a capture is a SESSION. A later SESSION replaces the values of the keys it contains. Writers add one after each adapter initialization, where `divisor` is `unknown` until a `SETDIV` request succeeds. A successful `SETDIV` transfer then sets the divisor to its `wValue`, without a new SESSION.

The USB serial number is not recorded, because on some chips it is the MAC address.

## CHAIN

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u64 | Time |
| 8 | u8 | TAP state, from the table below |
| 9 | u8 | Reserved |
| 10 | u16 | Number of TAP entries |
| 12 | u32 | Reserved |
| 16 | entries | TAP entries, back to back |

Entries follow scan order. The first enabled TAP is nearest TDO, so its bits are shifted first. Disabled TAPs are listed but take no part in scans.

Each entry has a 32-byte fixed part, then the name, then zero bytes up to a multiple of 8.

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u16 | IR length in bits |
| 2 | u8 | Entry flags |
| 3 | u8 | Name length in bytes |
| 4 | u32 | First expected IDCODE |
| 8 | u32 | IDCODE read by OpenOCD |
| 12 | u32 | Reserved |
| 16 | u64 | Current IR value |
| 24 | u64 | IR value OpenOCD shifts to bypass this TAP |
| 32 | UTF-8 | TAP name |

| Entry flag bit | Meaning when set |
| --- | --- |
| 0 | The TAP is enabled |
| 1 | The current IR value is reported |
| 2 | OpenOCD treats the TAP as bypassed. Valid only with bit 1 |
| 3 | The expected IDCODE is valid |
| 4 | The IDCODE read by OpenOCD is valid |

A writer leaves bit 1 clear when the IR is longer than 64 bits.

| TAP state | Value | TAP state | Value |
| --- | --- | --- | --- |
| Test-Logic-Reset | 0 | Pause-DR | 6 |
| Run-Test/Idle | 1 | Exit2-DR | 7 |
| Select-DR-Scan | 2 | Update-DR | 8 |
| Capture-DR | 3 | Select-IR-Scan | 9 |
| Shift-DR | 4 | Capture-IR | 10 |
| Exit1-DR | 5 | Shift-IR | 11 |
| Exit1-IR | 12 | Pause-IR | 13 |
| Exit2-IR | 14 | Update-IR | 15 |
| Unknown | 255 | | |

These values belong to this format. They are not OpenOCD's internal numbers.

### What the state in a CHAIN proves

TAP state and IR are what OpenOCD's software believed. OpenOCD updates them when it queues a scan, not when the adapter runs it.

- A reader may start decoding from a CHAIN only at the start of a synchronized capture, before the first bulk OUT transfer.
- After a loss, a CHAIN supplies topology only. See [Losing and regaining sync](#losing-and-regaining-sync).
- A writer that emits a CHAIN after adapter initialization or recovery sets the TAP state to 255 and clears flag bit 1.

## TRANSFER

One record per libusb call, in call order.

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u64 | `t_before`, read just before the call |
| 8 | u64 | `t_after`, read just after it returns |
| 16 | u32 | `requested` length |
| 20 | u32 | `actual` length |
| 24 | i32 | `result`, a libusb code, `0` on success |
| 28 | u32 | Timeout in milliseconds |
| 32 | u32 | JTAG queue number, or `0xFFFFFFFF` for none |
| 36 | u32 | Flush number |
| 40 | u32 | Offset of this slice in the host buffer |
| 44 | u32 | `pending_bits` before the call |
| 48 | u8 | Kind |
| 49 | u8 | Endpoint address, `0` for control |
| 50 | u8 | Reason |
| 51 | u8 | Reserved |
| 52 | 8 bytes | USB setup packet for control transfers, otherwise zero |
| 60 | u32 | Payload length |
| 64 | bytes | Payload |

| Kind | Value |
| --- | --- |
| Bulk OUT | 1 |
| Bulk IN | 2 |
| Control OUT | 3 |
| Control IN | 4 |

| Reason | Value | Used for |
| --- | --- | --- |
| None | 0 | Control transfers |
| Flush | 1 | Bulk OUT that ends with a FLUSH |
| Buffer full | 2 | Bulk OUT sent because the host buffer was full |
| IN high water | 3 | Bulk OUT sent because many captured bits were waiting |
| Response | 4 | Bulk IN that reads captured bits |
| Write-only drain | 5 | Bulk IN after a flush with no captured bits, to remove an empty packet |

**Lengths and payload**

- `actual` is valid on errors too. A call that timed out can have moved data.
- For control calls, libusb returns either a byte count or an error. Writers store the count in `actual` and `0` in `result`, or `0` in `actual` and the error in `result`.

| Capture | OUT payload | IN payload |
| --- | --- | --- |
| Full | `requested` bytes, the exact slice passed to libusb. The first `actual` were accepted | `actual` bytes |
| Metadata-only | None | None |

**Result codes**

| Code | Name | Code | Name |
| --- | --- | --- | --- |
| 0 | SUCCESS | -7 | TIMEOUT |
| -1 | IO | -8 | OVERFLOW |
| -2 | INVALID_PARAM | -9 | PIPE |
| -3 | ACCESS | -10 | INTERRUPTED |
| -4 | NO_DEVICE | -11 | NO_MEM |
| -5 | NOT_FOUND | -12 | NOT_SUPPORTED |
| -6 | BUSY | -99 | OTHER |

**Grouping**

- Bulk transfers carry the number of the OpenOCD JTAG queue that ran them. Control transfers never carry one, even when recovery sends them inside a queue.
- The flush number is shared by every bulk transfer up to and including the reads that follow a FLUSH, then rises by one. Control transfers carry the current number.
- `pending_bits` counts captured bits the host still expects. It includes bits for commands not sent yet, so it can exceed what the adapter holds.

## CLOCK_PAIR

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u64 | Monotonic time before |
| 8 | i64 | UTC, nanoseconds since 1970-01-01 |
| 16 | u64 | Monotonic time after |

The UTC reading was taken between the two monotonic ones. Their distance bounds the pairing error, not the accuracy of either clock.

## MARK

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u64 | Time |
| 8 | UTF-8 | Text |

A user or script placed the mark. Transfers between two marks happened between them, and were not necessarily caused by the marked command.

## DISCONTINUITY

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u64 | Time |
| 8 | u16 | Reason |
| 10 | 6 bytes | Reserved |

| Reason | Value |
| --- | --- |
| Unsynchronized start | 1 |
| Recovery started | 2 |
| Recovery succeeded | 3 |
| Recovery failed | 4 |

## END

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u64 | Time |
| 8 | u64 | Records stored before this one |
| 16 | u64 | Records lost |
| 24 | u64 | Bytes lost, counting whole records with header and padding |
| 32 | u64 | Time of the first lost record, `0` if none |
| 40 | u32 | Sequence of the first lost record, `0xFFFFFFFF` if none |
| 44 | u32 | Lost DISCONTINUITY records, one bit per reason, `1 << reason` |

The time of a lost record is its first time field.

When its buffer cannot hold a record, a version 0.1 writer drops that record whole and stores nothing more except END. The stored part of a capture therefore has no gaps. END's own `sequence` is records stored plus records lost.

## Reading a capture

| Condition | Outcome |
| --- | --- |
| END is present and is the last record | Complete |
| The file ends before END, or inside a record | Incomplete. Use every whole record |
| A known record has a body shorter than its fixed part, or its inner lengths do not fit | Malformed. Use the records before it and stop |
| Bytes follow END | Malformed. Use the records up to END |
| Unknown major version or `RING` set | Unsupported. Read nothing |

A corrupt `body_length` that points past the end of the file looks the same as truncation, and is reported as incomplete.

"Complete" describes the file. END may still report lost records.

### Compatibility

A newer minor version may add record types, append fields to a fixed body, add flags or add values to an enumeration. Readers skip unknown record types and count them, ignore extra bytes in a known fixed body, and show unknown values as numbers. TRANSFER, SESSION, MARK and CHAIN end in variable data, so their layout cannot grow without a new major version.

## Adapter commands

This section describes how payloads map to JTAG clocks.

**Bulk OUT** payloads are a stream of 4-bit commands, high nibble first.

| Nibble | Command |
| --- | --- |
| `0`-`7` | One TCK cycle. Bit 0 is TDI, bit 1 is TMS, bit 2 captures TDO |
| `8`, `9` | Set SRST to bit 0 |
| `A` | FLUSH |
| `B` | Reserved |
| `C`-`F` | Repeat |

A repeat nibble carries `r`, its low two bits. It runs the last non-repeat command `r << (2 * n)` more times, where `n` is the number of repeat nibbles already seen since that command. **This state carries over from one transfer to the next**, so transfers cannot be decoded one at a time. Only accepted bytes count.

**Bulk IN** payloads hold one bit per capturing clock, least significant bit first. FLUSH fills the last byte with zero bits, and the next captured bit starts a new byte. Without a FLUSH, bits continue across OUT and IN transfers with no realignment. A FLUSH with nothing captured since the last one adds no data, so a second FLUSH used to fill a byte is harmless.

TDO is unknown for clocks that did not capture it.

**Control transfers** do not pass through the command stream. Their order against queued clocks is not known.

| `bRequest` | Name | Effect |
| --- | --- | --- |
| 0 | SETDIV | TCK divisor is `wValue` |
| 1 | SETIO | Drives pins from `wValue`. Bits 0 to 4 are TDI, TMS, TCK, TRST and SRST |
| 2 | GETTDO | Reads TDO into one byte |
| 3 | SET_CHIPID | Tells a bridge which chip is attached |

A standard GET_DESCRIPTOR request reads the adapter capabilities.

## Losing and regaining sync

A successful bulk OUT shows that the adapter accepted the bytes. It does not show that the clocks ran. Captured TDO read later confirms the clocks up to that capture.

| Event | Becomes unknown | Known again |
| --- | --- | --- |
| Bulk IN fails, or returns data a drain did not expect | TDO bits and anything decoded from them | At the next FLUSH boundary with no pending bits |
| Bulk OUT fails, or a record is missing | Clocks, TAP state, IR and TDO | TAP state after five consecutive TMS=1 clocks in accepted bytes. IR then holds its reset default, and is known after a full IR scan |
| Recovery started | Everything | As for a failed OUT, using transfers after recovery succeeded |
| Unsynchronized start | Everything | As for a failed OUT |
| Reserved nibble | As for a failed OUT | As for a failed OUT |
| SETIO | TAP state and IR | As for a failed OUT |

- A repeat nibble has no meaning until the first non-repeat command after a loss.
- A write-only drain that times out or returns an empty packet, with no data, loses nothing. Neither is an error to report.
- An empty response read followed by another read loses nothing.
- An SRST change resets target debug state. Values learned from the target, such as DMI address width, are read again before use.

## Fixtures

`test/fixtures/debug-transport/` holds synthetic captures and `manifest.json` with their SHA-256 digests. `scripts/gen-debug-transport-fixtures.ts` writes them. Any change to this format changes both. OpenOCD keeps a copy of the captures its writer can produce, and its tests record the same data and compare the files.

This document, the captures and the manifest are licensed under MIT OR Apache-2.0, so other projects can copy them. The licence texts are in `LICENSE-MIT` in this directory and `LICENSE` at the repository root.
