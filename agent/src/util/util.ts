import { Readable, Writable } from "stream";
import { ChildProcess } from "child_process";
import { WriteStream } from "fs";
import { util } from "@fs/ppaas-common";

// It's application-system-service-last-3-octets
const PREFIX: string = `${util.APPLICATION_NAME.toLowerCase()}-${util.SYSTEM_NAME.toLowerCase()}-app-`;

export function getHostname (): string {
  const ipAddress = util.getLocalIpAddress();
  const split: string[] = ipAddress.split(".");
  if (split.length !== 4) {
    throw new Error("Could not get last 3 octets of IP address from: " + ipAddress);
  }
  const hostname = PREFIX + split.slice(1).join("-");
  return hostname;
}

/**
 * Pipes a child process's stdout and stderr into the given streams. pipe() ends each destination once its source
 * reaches EOF, so callers must not end them on the child's "exit" event: "exit" can fire before stdout and stderr
 * are drained, which truncates the output and throws ERR_STREAM_WRITE_AFTER_END on the last piped write.
 * A file WriteStream is piped once it opens.
 */
export function pipeChildOutput (child: ChildProcess, destinations: { stdout: Writable, stderr: Writable }): void {
  pipeWhenOpen(child.stdout, destinations.stdout);
  pipeWhenOpen(child.stderr, destinations.stderr);
}

function pipeWhenOpen (source: Readable | null, destination: Writable): void {
  if (!source) {
    return;
  }
  if (destination instanceof WriteStream && destination.pending) {
    destination.once("open", () => source.pipe(destination));
  } else {
    source.pipe(destination);
  }
}

/**
 * Waits for every stream to emit "close" (or to have closed already). Resolves true when they all closed,
 * or false if timeoutMs passes first, so a stalled pipe can't block the caller forever.
 */
export async function waitForStreamsClosed (streams: Writable[], timeoutMs: number): Promise<boolean> {
  const closed = Promise.all(streams.map((stream) => stream.closed
    ? Promise.resolve()
    : new Promise<void>((resolve) => stream.once("close", () => resolve()))
  )).then(() => true);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([closed, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
