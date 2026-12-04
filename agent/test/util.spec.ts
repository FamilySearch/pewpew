import { LogLevel, log, util } from "@fs/ppaas-common";
import { createWriteStream, promises as fs } from "fs";
import { getHostname, pipeChildOutput } from "../src/util/util.js";
import { Writable } from "stream";
import { expect } from "chai";
import { join } from "path";
import { spawn } from "child_process";
import { tmpdir } from "os";

describe("Util", () => {
  let ipAddress: string | undefined;

  describe("getLocalIpAddress", () => {
    it("getLocalIpAddress should retrieve an ipaddress", (done: Mocha.Done) => {
      ipAddress = util.getLocalIpAddress();
      log("ipAddress = " + ipAddress, LogLevel.DEBUG);
      expect(ipAddress).to.not.equal(undefined);
      expect(/\d+\.\d+\.\d+\.\d+/.test(ipAddress), ipAddress).to.equal(true);
      done();
    });
  });

  describe("getHostName", () => {
    it("getHostName should create the hostname from the Ip", (done: Mocha.Done) => {
      if (ipAddress) {
        const hostname = getHostname();
        log("hostname = " + hostname, LogLevel.DEBUG);
        expect(/\w+-\w+-app-\d+-\d+-\d+/.test(hostname), hostname).to.equal(true);
        done();
      } else {
        done(new Error("ipAddress was not set"));
      }
    });
  });

  describe("pipeChildOutput", () => {
    const OUTPUT_BYTES = 1024 * 1024;
    // A child that writes OUTPUT_BYTES of `fill` to stdout and to stderr, then exits
    const spawnWriter = (fill: string) => spawn(process.execPath, ["-e",
      `process.stdout.write(Buffer.alloc(${OUTPUT_BYTES}, "${fill}")); process.stderr.write(Buffer.alloc(${OUTPUT_BYTES}, "${fill}"));`
    ]);

    // Resolves once the child has closed and every destination has finished, or rejects if that takes over 5 s
    // (a destination ended early stops the pipe, so the child's stdout is never drained and "close" never fires)
    const waitForOutput = (child: ReturnType<typeof spawn>, destinations: Writable[]) => {
      const done = Promise.all([
        new Promise<void>((resolve) => child.once("close", () => resolve())),
        ...destinations.map((destination) => new Promise<void>((resolve, reject) => {
          destination.once("finish", () => resolve());
          destination.once("error", reject);
        }))
      ]);
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("output never finished: child close or destination finish did not fire")), 5000);
      });
      return Promise.race([done, timeout]).finally(() => clearTimeout(timer));
    };

    it("should write all output to slow destinations without ending them early", async () => {
      // Each write is acknowledged 1 ms later, like a slow disk. Ending the streams on "exit" truncated every run
      for (let run = 0; run < 3; run++) {
        const received = { stdout: 0, stderr: 0 };
        const slowDestination = (key: keyof typeof received) => new Writable({
          write (chunk: Buffer, _encoding, callback) {
            received[key] += chunk.length;
            setTimeout(callback, 1);
          }
        });
        const destinations = { stdout: slowDestination("stdout"), stderr: slowDestination("stderr") };
        const child = spawnWriter("a");
        pipeChildOutput(child, destinations);
        await waitForOutput(child, [destinations.stdout, destinations.stderr]);
        expect(received, `run ${run}`).to.deep.equal({ stdout: OUTPUT_BYTES, stderr: OUTPUT_BYTES });
      }
    });

    it("should append a restarted child's output to the same files", async () => {
      // restartOnFailure opens new append-mode streams on the same files for each run
      const directory = await fs.mkdtemp(join(tmpdir(), "pipechildoutput-"));
      try {
        const stdoutFile = join(directory, "stdout.log");
        const stderrFile = join(directory, "stderr.log");
        for (const fill of ["a", "b"]) {
          const destinations = {
            stdout: createWriteStream(stdoutFile, { flags: "a" }),
            stderr: createWriteStream(stderrFile, { flags: "a" })
          };
          const child = spawnWriter(fill);
          pipeChildOutput(child, destinations);
          await waitForOutput(child, [destinations.stdout, destinations.stderr]);
        }
        const expected = "a".repeat(OUTPUT_BYTES) + "b".repeat(OUTPUT_BYTES);
        for (const file of [stdoutFile, stderrFile]) {
          const contents = await fs.readFile(file, "utf8");
          expect(contents.length, file).to.equal(expected.length);
          expect(contents === expected, `${file} should hold the first run's output followed by the second's`).to.equal(true);
        }
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    });
  });
});
