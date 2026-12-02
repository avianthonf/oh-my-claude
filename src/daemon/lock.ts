import { closeSync, openSync } from "node:fs";
import { dlopen } from "bun:ffi";

const LOCK_EX = 2;
const LOCK_NB = 4;

const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
	flock: { args: ["i32", "i32"], returns: "i32" },
}).symbols;

/**
 * Takes an exclusive, non-blocking flock on `path`. Returns the held fd, or null when another
 * open file description holds the lock. The lock is released when the fd closes or the process exits.
 */
export function tryLock(path: string): number | null {
	const fd = openSync(path, "a");
	if (libc.flock(fd, LOCK_EX | LOCK_NB) === 0) return fd;
	closeSync(fd);
	return null;
}
