import { ChildProcess, spawn } from "child_process";
import {
  LogLevel,
  MessageType,
  PpaasCommunicationsMessage,
  PpaasS3File,
  PpaasS3Message,
  PpaasTestId,
  PpaasTestMessage,
  PpaasTestStatus,
  StopKillMessageData,
  TestMessage,
  TestStatus,
  TestStatusMessage,
  UpdateYamlMessageData,
  YamlParser,
  ec2,
  log,
  logger,
  s3,
  sqs,
  util
} from "@fs/ppaas-common";
import { WriteStream, createWriteStream } from "fs";
import { getHostname, pipeChildOutput, waitForStreamsClosed } from "./util/util.js";
import fs from "fs/promises";
import { join as pathJoin } from "path";
import { platform } from "os";
import { rimraf } from "rimraf";
import semver from "semver";

const logConfig = logger.config;
const { deleteTestScalingMessage, refreshTestScalingMessage } = sqs;
const { poll, sleep } = util;
const createStatsFileName = util.createStatsFileName;

const DEFAULT_PEWPEW_PARAMS = [
  "run",
  "-f", "json",
  "-w"
];

const PEWPEW_PATH: string = process.env.PEWPEW_PATH || util.PEWPEW_BINARY_EXECUTABLE;
const DOWNLOAD_PEWPEW: boolean = process.env.DOWNLOAD_PEWPEW?.toLowerCase() === "true";
const LOCAL_FILE_LOCATION: string = process.env.LOCAL_FILE_LOCATION || process.env.TEMP || "/tmp";
const RESULTS_FILE_MAX_WAIT: number = parseInt(process.env.RESULTS_FILE_MAX_WAIT || "0", 10) || 5000; // S3_UPLOAD_INTERVAL + this Could take up to a minute
const KILL_MAX_WAIT: number = parseInt(process.env.KILL_MAX_WAIT || "0", 10) || 180000; // How long to wait between SIGINT (Ctrl-C) and SIGKILL
// How long to wait for a finished run's stdout/stderr files to finish writing, before the final upload or a restart
const OUTPUT_CLOSE_TIMEOUT_MS: number = 5000;
const ALLOW_TEST_OVERAGE: number = parseInt(process.env.ALLOW_TEST_OVERAGE || "0", 10) || 300000;
export const SPLUNK_FORWARDER_EXTRA_TIME: number = parseInt(process.env.SPLUNK_FORWARDER_EXTRA_TIME || "0", 10) || 10000;
export const SPLUNK_LOGS_CLEANUP: boolean = process.env.SPLUNK_LOGS_CLEANUP?.toLowerCase() === "true";
/** Have to run for at least 5 minutes for us to restart */
const MIN_RUNTIME_FOR_RETRY: number = parseInt(process.env.MIN_RUNTIME_FOR_RETRY || "0", 10) || 300000;
export const IS_RUNNING_IN_AWS: boolean = process.env.APPLICATION_NAME !== undefined && process.env.SYSTEM_NAME !== undefined;
/** Wait to start the test to make sure we don't scale in (ms) */
const TEST_START_DELAY_MIN_UPTIME: number = parseInt(process.env.TEST_START_DELAY_MIN_UPTIME || "0", 10) || (IS_RUNNING_IN_AWS ? 240000 : 30000);
/** Wait to start the test to make sure we don't scale in (ms) */
const TEST_START_DELAY_FOR_SCALE: number = parseInt(process.env.TEST_START_DELAY_FOR_SCALE || "0", 10) || (IS_RUNNING_IN_AWS ? 120000 : 3000);
/** Refresh our message on the queue (ms) */
const TEST_START_SLEEP_FOR_SCALE: number = parseInt(process.env.TEST_START_SLEEP_FOR_SCALE || "0", 10) || (IS_RUNNING_IN_AWS ? 30000 : 3000);
// How long should we sleep before we try to get another message if we get none and it comes back too fast
const COMMUCATION_NO_MESSAGE_DELAY: number = parseInt(process.env.COMMUCATION_NO_MESSAGE_DELAY || "0", 10) || (10 * 1000);
const VERSION_SPECIFIC_RESULTS_FILE: string = "0.5.4";
const VERSION_RESTART_TEST_AT_TIME: string = "0.5.5";
const TEN_MINUTES: number = 10 * 60000;
export const BYPASS_PARSER_RUNTIME_DEFAULT: number = 60;

// Export for testing
export async function findYamlCreatedFiles (localPath: string, yamlFile: string, additionalFiles: string[] | undefined): Promise<string[] | undefined> {
  try {
    log(`findYamlCreatedFiles: ${localPath}}`, LogLevel.DEBUG);
    const files = await fs.readdir(localPath);
    log(`findYamlCreatedFiles files: ${files}}`, LogLevel.DEBUG);
    if (files) {
      additionalFiles = additionalFiles || [];
      // Find files that aren't the yamlFile or additionalFile, a results file, or the pewpew executable
      const YamlCreatedFiles = files.filter((file) => file !== yamlFile && !additionalFiles!.includes(file)
        && !(file.startsWith("stats-") && file.endsWith(".json")) && !util.PEWPEW_BINARY_EXECUTABLE_NAMES.includes(file));
      log(`YamlCreatedFiles: ${YamlCreatedFiles}}`, LogLevel.DEBUG);
      if (YamlCreatedFiles.length > 0) {
        return YamlCreatedFiles; // Don't return the joined path
      }
    }
    return undefined;
  } catch (error) {
    log("Could not Find Yaml Created Files", LogLevel.WARN, error);
    throw error;
  }
}

// Export for testing
export function versionGreaterThan (currentVersion: string, compareVersion: string): boolean {
  // If the current version is latest then we're always greater than or equal to
  if (currentVersion === util.PEWPEW_VERSION_LATEST) { return true; }
  // If the compareVersion is latest, then only currrentVersion=latest is greater
  if (compareVersion === util.PEWPEW_VERSION_LATEST) { return false; }

  return semver.gt(currentVersion, compareVersion);
}

// Export for testing
export const getEndTime = (startTime: number, testRunTimeMn: number) => startTime + (testRunTimeMn * 60000);

// Export for testing
export function copyTestStatus (ppaasTestStatus: PpaasTestStatus, s3Status: TestStatusMessage | undefined, overwriteStatus: TestStatusMessage) {
  // Future proof if we add new things. Copy all properties over, then copy the new ones we created in.
  Object.assign(ppaasTestStatus, s3Status || {}, overwriteStatus);
}

/** instanceId doesn't change, so we'll save it after the first call as the instanceId or an Error */
let globalInstanceId: string | Error | undefined;
async function getInstanceId (): Promise<string> {
  if (typeof globalInstanceId === "string") {
    log("instanceId string: " + globalInstanceId, LogLevel.DEBUG, globalInstanceId);
    return globalInstanceId;
  }
  if (globalInstanceId instanceof Error) {
    log("instanceId instanceof Error", LogLevel.DEBUG, globalInstanceId);
    throw globalInstanceId;
  }

  try {
    log("instanceId getInstanceId", LogLevel.DEBUG, globalInstanceId);
    globalInstanceId = await ec2.getInstanceId();
    log("instanceId new string: " + globalInstanceId, LogLevel.DEBUG, globalInstanceId);
  } catch (error) {
    globalInstanceId = error instanceof Error ? error : new Error(String(error));
    log("instanceId new Error: " + globalInstanceId, LogLevel.DEBUG, globalInstanceId);
    throw globalInstanceId;
  }
  return globalInstanceId;
}
if (IS_RUNNING_IN_AWS) {
  getInstanceId().catch((error: unknown) => log("Could not retrieve instanceId", LogLevel.WARN, error));
}

export class PewPewTest {
  protected resultsFileMaxWait: number;
  protected started: boolean = false;
  protected pewpewRunning: boolean = false;
  protected uploadRunning: boolean = false;
  protected communicationsRunning: boolean = false;
  protected stopCalled: boolean = false;
  protected testMessage: PpaasTestMessage;
  protected ppaasTestId: PpaasTestId;
  protected ppaasTestStatus: PpaasTestStatus;
  protected startTime: Date | undefined;
  protected testEnd: number | undefined;
  protected pewpewEnd: number | undefined;
  protected localPath: string;
  protected pewpewProcess: ChildProcess | undefined;
  protected iteration: number;
  protected yamlS3File: PpaasS3File;
  protected additionalS3Files: PpaasS3File[] | undefined;
  protected pewpewStdOutS3File: PpaasS3File | undefined;
  protected pewpewStdErrS3File: PpaasS3File | undefined;
  protected pewpewResultsS3File: PpaasS3File | undefined;
  /** The current run's stdout/stderr files, which pipe() may still be flushing after pewpew exits */
  protected pewpewOutputStreams: WriteStream[] = [];
  public static readonly serverStart: Date = new Date();

  public constructor (testMessage: PpaasTestMessage) {
    if (!testMessage.testId || !testMessage.s3Folder || !testMessage.yamlFile || (!testMessage.testRunTimeMn && !testMessage.bypassParser)) {
      log("testData was missing data", LogLevel.WARN, testMessage.sanitizedCopy());
      throw new Error("New Test Message was missing testId, s3Folder, yamlFile, or testRunTime");
    }
    this.resultsFileMaxWait = testMessage.bucketSizeMs + RESULTS_FILE_MAX_WAIT;
    this.testMessage = testMessage;
    // Remove any invalid file characters from testId, or just allow letters, numbers, and dash/underscore
    this.testMessage.testId = this.testMessage.testId.replace(/[^\w\d-_]/g, "");
    this.ppaasTestId = PpaasTestId.getFromTestId(this.testMessage.testId);
    let ipAddress: string | undefined;
    let hostname: string | undefined;
    try {
      ipAddress = util.getLocalIpAddress();
      hostname = getHostname();
    } catch (error) {
      log("Could not retrieve ipAddress", LogLevel.WARN, error);
    }
    // Save this data to put back in after we read the current info from s3 on delay
    const startTime = Date.now();
    const newTestStatus: TestStatusMessage = {
      startTime,
      endTime: getEndTime(startTime, this.testMessage.testRunTimeMn || BYPASS_PARSER_RUNTIME_DEFAULT),
      resultsFilename: [],
      status: TestStatus.Created,
      queueName: PpaasTestMessage.getAvailableQueueNames()[0], // Length will be 1 on the agents
      version: testMessage.version,
      ipAddress,
      hostname,
      userId: testMessage.userId
    };
    this.ppaasTestStatus = new PpaasTestStatus(this.ppaasTestId, newTestStatus);
    const s3Folder = this.testMessage.s3Folder;
    const localDirectory = this.localPath = pathJoin(LOCAL_FILE_LOCATION, this.testMessage.testId);
    this.yamlS3File = new PpaasS3File({ filename: this.testMessage.yamlFile, s3Folder, localDirectory });
    if (testMessage.additionalFiles && testMessage.additionalFiles.length > 0) {
      this.additionalS3Files = testMessage.additionalFiles.map((filename: string) =>
        new PpaasS3File({ filename, s3Folder, localDirectory }));
    }
    this.iteration = 0;
    // Load future additions on delay so we don't overwrite with undefined
    PpaasTestStatus.getStatus(this.ppaasTestId)
    .then((s3TestStatus: PpaasTestStatus | undefined) => {
      if (s3TestStatus) {
        copyTestStatus(this.ppaasTestStatus, s3TestStatus.getTestStatusMessage(), newTestStatus);
        log(`PpaasTestStatus.getStatus(${this.testMessage.testId}) found status`, LogLevel.DEBUG, {
          s3TestStatus: s3TestStatus.getTestStatusMessage(),
          newTestStatus,
          ppaasTestStatus: this.ppaasTestStatus.getTestStatusMessage()
        });
      } else {
        throw new Error(`PpaasTestStatus.getStatus(${this.testMessage.testId}) returned undefined`);
      }
    })
    .catch((error: any) => log("Could not retrieve PpaasTestStatus from s3 to save previous data", LogLevel.WARN, error));
    getInstanceId()
    .then((instanceId: string) => {
      log("instanceId: " + instanceId, LogLevel.DEBUG);
      newTestStatus.instanceId = this.ppaasTestStatus.instanceId = instanceId;
    })
    .catch((error: unknown) => log("Could not retrieve instanceId", LogLevel.INFO, error));
  }

  // Create a sanitized copy which doesn't have the environment variables which may have passwords
  public sanitizedCopy (): {
    started: boolean,
    pewpewRunning: boolean,
    uploadRunning: boolean,
    communicationsRunning: boolean,
    stopCalled: boolean,
    testMessage: Omit<TestMessage, "envVariables"> & { envVariables: string[] },
    ppaasTestStatus: TestStatusMessage,
    startTime: Date | undefined,
    testEnd: number | undefined,
    pewpewEnd: number | undefined,
    localPath: string,
    pewpewProcess: ChildProcess | undefined,
    iteration: number,
    yamlS3File: string,
    additionalS3Files: string[] | undefined,
    pewpewStdOutS3File: string | undefined,
    pewpewStdErrS3File: string | undefined,
    pewpewResultsS3File: string | undefined,
    serverStart: Date
  } {
    return {
      started: this.started,
      pewpewRunning: this.pewpewRunning,
      uploadRunning: this.uploadRunning,
      communicationsRunning: this.communicationsRunning,
      stopCalled: this.stopCalled,
      testMessage: this.testMessage.sanitizedCopy(),
      ppaasTestStatus: this.ppaasTestStatus.sanitizedCopy(),
      startTime: this.startTime,
      testEnd: this.testEnd,
      pewpewEnd: this.pewpewEnd,
      localPath: this.localPath,
      pewpewProcess: this.pewpewProcess,
      iteration: this.iteration,
      yamlS3File: this.yamlS3File.remoteUrl,
      additionalS3Files: this.additionalS3Files ? this.additionalS3Files.map((file) => file.remoteUrl) : undefined,
      pewpewStdOutS3File: this.pewpewStdOutS3File?.remoteUrl,
      pewpewStdErrS3File: this.pewpewStdErrS3File?.remoteUrl,
      pewpewResultsS3File: this.pewpewResultsS3File?.remoteUrl,
      serverStart: PewPewTest.serverStart
    };
  }

  // Override toString so we can not log the environment variables which may have passwords
  public toString (): string {
    return JSON.stringify(this.sanitizedCopy());
  }

  public getStarted (): boolean {
    return this.started;
  }

  public getRunning (): boolean {
    return this.pewpewRunning;
  }

  public getTestId (): string | undefined {
    return this.testMessage.testId;
  }

  public getYamlFile (): string | undefined {
    return this.testMessage.yamlFile;
  }

  public getUserId (): string | undefined {
    return this.testMessage.userId || this.ppaasTestStatus.userId;
  }

  public getResultsFile (): string | undefined {
    return this.pewpewResultsS3File && this.pewpewResultsS3File.localFilePath;
  }

  public getResultsFileS3 (): string | undefined {
    return this.pewpewResultsS3File && this.pewpewResultsS3File.remoteUrl;
  }

  public getTestStatusMessage () {
    return this.ppaasTestStatus.getTestStatusMessage();
  }

  // Log wrapper that adds the testId
  protected log (message: string, level?: LogLevel, ...datas: any[]) {
    log(message, level, ...datas, { testId: this.testMessage.testId, yamlFile: this.testMessage.yamlFile });
  }

  protected async writeTestStatus () {
    try {
      await this.ppaasTestStatus.writeStatus();
    } catch (error) {
      this.log("Could not write ppaasTestStatus", LogLevel.WARN, error, { ppaasTestStatus: this.ppaasTestStatus });
    }
  }

  protected async sendTestStatus (messageType: MessageType = MessageType.TestStatus) {
    const messageData: TestStatusMessage = this.ppaasTestStatus.getTestStatusMessage();
    try {
      const { testId } = this.testMessage;
      const messageId = await new PpaasCommunicationsMessage({ testId, messageType, messageData }).send();
      this.log(`Sent testStatus ${messageType}: " ${messageId}`, LogLevel.DEBUG, { messageData, messageId });
    } catch (error) {
      this.log("Could not send TestStatus", LogLevel.WARN, error, { messageData });
    }
  }

  protected async refreshTestScalingMessage () {
    try {
      const messageId = await refreshTestScalingMessage();
      this.log(`Sent refreshTestScalingMessage: " ${messageId}`, LogLevel.DEBUG, {  messageId });
    } catch (error) {
      this.log("Error calling refreshTestScalingMessage", LogLevel.WARN, error);
    }
  }

  protected async deleteTestScalingMessage () {
    try {
      const messageId = await deleteTestScalingMessage();
      this.log(`deleteTestScalingMessage: " ${messageId}`, LogLevel.DEBUG, {  messageId });
    } catch (error) {
      this.log("Error calling deleteTestScalingMessage", LogLevel.WARN, error);
    }
  }

  /** * Retrieves a test from the SQS queue and returns a Test object ** */
  public static async retrieve (): Promise<PewPewTest | undefined> {
    const ppaasTestMessage: PpaasTestMessage | undefined = await PpaasTestMessage.getNewTestToRun();
    log(`getNewTestToRun() at ${Date.now()}`, LogLevel.DEBUG, ppaasTestMessage && ppaasTestMessage.sanitizedCopy());
    if (!ppaasTestMessage) { return undefined; }
    const newTest = new this(ppaasTestMessage);
    return newTest;
  }

  /** * Launches the pewpew process and waits for it to complete, throws on error ** */
  public async launch (): Promise<void> {
    this.log(`PewpewTest.launch() at ${Date.now()}`, LogLevel.DEBUG);
    try {
      // Keep alive
      await this.refreshTestScalingMessage();
      // Create Local Path
      try {
        await fs.mkdir(this.localPath); // What to do if it already exists?
      } catch (error) {
        if (!error || (error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
      this.log(`localPath created = ${this.localPath}`, LogLevel.DEBUG);

      // Download file(s)
      const yamlLocalPath: string = await this.yamlS3File.download(true);
      this.log(`getFile(${this.testMessage.yamlFile}) result = ${yamlLocalPath}`, LogLevel.DEBUG);
      // Always call this even if it isn't logged to make sure the file downloaded
      this.log(`fs.access(${yamlLocalPath}) stats = ${JSON.stringify(await fs.access(yamlLocalPath))}`, LogLevel.DEBUG);

      let pewpewPath = PEWPEW_PATH;
      this.log(`pewpewPath: ${pewpewPath}`, LogLevel.DEBUG, { PEWPEW_PATH, DOWNLOAD_PEWPEW });
      // Download the pewpew executable if needed
      if (DOWNLOAD_PEWPEW) {
        // version check in the test message
        const version = this.testMessage.version || util.PEWPEW_VERSION_LATEST;
        const localDirectory = this.localPath;
        const s3Folder = `${util.PEWPEW_BINARY_FOLDER}/${version}`;
        this.log(`os.platform() = ${platform()}`, LogLevel.DEBUG, { version, s3Folder, filename: util.PEWPEW_BINARY_EXECUTABLE });
        const pewpewS3File: PpaasS3File = new PpaasS3File({
          filename: util.PEWPEW_BINARY_EXECUTABLE,
          s3Folder,
          localDirectory
        });
        pewpewPath = await pewpewS3File.download(true);
        this.log(`getFile("${util.PEWPEW_BINARY_EXECUTABLE}") result = ${pewpewPath}`, LogLevel.DEBUG);
        // If the version isn't there, this will throw (since we can't find it)
        if (platform() !== "win32") {
          // We need to make it executable for non-windows
          await fs.chmod(pewpewPath, 0o775);
        }
        // Always call this even if it isn't logged to make sure the file downloaded
        this.log(`fs.stat(${pewpewPath}) access = ${JSON.stringify(await fs.access(pewpewPath))}`, LogLevel.DEBUG);
      }

      // Download Additional Files after pewpew so we can push custom pewpew binaries as part of our tests (if needed)
      if (this.additionalS3Files && this.additionalS3Files.length > 0) {
        for (const s3File of this.additionalS3Files) {
          const additionalFile: string = await s3File.download(true);
          this.log(`getFile(${s3File.localFilePath}) result = ${additionalFile}`, LogLevel.DEBUG);
          // Always call this even if it isn't logged to make sure the file downloaded
          this.log(`fs.access(${additionalFile}) stats = ${JSON.stringify(await fs.access(additionalFile))}`, LogLevel.DEBUG);
        }
      }

      // Create the log files
      const pewpewParams = [...DEFAULT_PEWPEW_PARAMS, "-d", this.localPath, yamlLocalPath];
      // Splunk log, Stdout, and Stderr going to S3. Write to Splunk directory then upload to S3
      // These must be named app*.json
      const s3Folder = this.testMessage.s3Folder;
      this.pewpewStdOutS3File = new PpaasS3File({
        filename: logger.pewpewStdOutFilename(this.testMessage.testId),
        s3Folder,
        localDirectory: logConfig.LogFileLocation,
        tags: s3.defaultTestExtraFileTags()
      });
      this.log(`pewpewStdOutFilename = ${this.pewpewStdOutS3File.localFilePath}`, LogLevel.DEBUG);
      this.pewpewStdErrS3File =  new PpaasS3File({
        filename: logger.pewpewStdErrFilename(this.testMessage.testId),
        s3Folder,
        localDirectory: logConfig.LogFileLocation,
        tags: s3.defaultTestExtraFileTags()
      });
      this.log(`pewpewStdErrS3File = ${this.pewpewStdErrS3File.localFilePath}`, LogLevel.DEBUG);

      // Don't clone the current environment for security. Create a new environment only with the test environment variables
      // Create a few variations of SPLUNK_PATH/SPLUNK_LOCATION for tests to use
      for (const splunkPath of logger.PEWPEW_SPLUNK_INJECTED_VARIABLES) {
        this.testMessage.envVariables[splunkPath] = logConfig.LogFileLocation;
      }
      if (this.testMessage.envVariables["RUST_BACKTRACE"] === undefined) {
        this.testMessage.envVariables.RUST_BACKTRACE = "1";
      }
      if (this.testMessage.envVariables["RUST_LOG"] === undefined) {
        this.testMessage.envVariables.RUST_LOG = "warn";
      }
      this.log("envVariables", LogLevel.DEBUG, Object.keys(this.testMessage.envVariables));
      this.log("envVariables", LogLevel.TRACE, this.testMessage.envVariables);
      // There is still a race condition where this ec2 instance is slated for scale in
      // But hasn't scaled in yet. We get like 30 seconds of run, then the instance dies.
      // We'll sleep for 90 seconds, but refresh our lockout every 30 seconds
      const testDelayStart: number = Date.now();
      const serverUptime: number = testDelayStart - PewPewTest.serverStart.getTime();
      // Check if the machine just came up and don't delay.
      log("testDelayStart", LogLevel.DEBUG, { testDelayStart, serverUptime, date: new Date(testDelayStart), serverStart: PewPewTest.serverStart, TEST_START_DELAY_MIN_UPTIME, TEST_START_DELAY_FOR_SCALE });
      let loopCount: number = 0;
      // If the server has been up less than 5 minutes/TEST_START_DELAY_MIN_UPTIME, don't wait
      // If the server has been up more than TEST_START_DELAY_MIN_UPTIME, then sleep (and refresh) TEST_START_DELAY_FOR_SCALE
      while (serverUptime > TEST_START_DELAY_MIN_UPTIME && Date.now() - testDelayStart < TEST_START_DELAY_FOR_SCALE) {
        await sleep(TEST_START_SLEEP_FOR_SCALE);
        await this.refreshTestScalingMessage();
        await this.testMessage.extendMessageLockout();
        log("refreshTestScalingMessage && extendMessageLockout loop " + loopCount++, LogLevel.DEBUG);
      }
      log("refreshTestScalingMessage && extendMessageLockout end", LogLevel.DEBUG, { testDelayStart, testDelayEnd: Date.now(), diff: Date.now() - testDelayStart});
      this.startTime = new Date();
      this.testEnd = getEndTime(this.startTime.getTime(), this.testMessage.testRunTimeMn || 60);
      this.ppaasTestStatus.startTime = this.startTime.getTime();
      this.ppaasTestStatus.endTime = this.testEnd;
      const minTimeForRetry = this.startTime.getTime() + MIN_RUNTIME_FOR_RETRY;
      this.started = true;
      let pewpewRestart;
      do {
        // Finish the previous run's output before appending this run's, so the files stay in order
        if (this.pewpewOutputStreams.length > 0 && !await waitForStreamsClosed(this.pewpewOutputStreams, OUTPUT_CLOSE_TIMEOUT_MS)) {
          this.log(`Previous pewpew output files did not close within ${OUTPUT_CLOSE_TIMEOUT_MS}ms, restarting anyway`, LogLevel.WARN);
        }
        if (this.stopCalled) {
          break;
        }
        this.pewpewRunning = true;
        pewpewRestart = false;
        // Append mode, so a restart adds to the same files
        const pewpewOutStream: WriteStream = createWriteStream(this.pewpewStdOutS3File!.localFilePath, { flags: "a" });
        const pewpewErrorStream: WriteStream = createWriteStream(this.pewpewStdErrS3File!.localFilePath, { flags: "a" });
        this.pewpewOutputStreams = [pewpewOutStream, pewpewErrorStream];
        // Launch the test
        const pewpewPromise = new Promise<void>((resolve, reject) => {
          // Add named results file and restart at position
          const pewpewParamsThisRun: string[] = [...pewpewParams];
          if (versionGreaterThan(this.testMessage.version, VERSION_SPECIFIC_RESULTS_FILE)) {
            pewpewParamsThisRun.push("-o", createStatsFileName(this.testMessage.testId, this.iteration));
          }
          // If we're on a second run through, and we have a version that supports it, start at x seconds
          if (this.iteration > 0 && versionGreaterThan(this.testMessage.version, VERSION_RESTART_TEST_AT_TIME)) {
            pewpewParamsThisRun.push("-t", `${Math.round((Date.now() - this.startTime!.getTime()) / 1000)}s`);
          }
          this.log(`Running ${this.iteration}: ${pewpewPath} ${pewpewParamsThisRun.join(" ")}`, LogLevel.DEBUG, pewpewParams);
          const pewpewProcess = spawn(pewpewPath, pewpewParamsThisRun, { cwd: this.localPath, env: this.testMessage.envVariables })
          .on("error", (e: unknown) => {
            this.log(`pewpew error: ${e instanceof Error ? e.message : e}`, LogLevel.ERROR, e);
            // If error includes `spawn pewpew ENOENT` then it never started. No need to stop
            if (`${e}`.includes("spawn pewpew")) {
              reject(e);
            } else {
              this.internalStop().catch((error) => this.log("error stopping", LogLevel.WARN, error));
              // The exit after stop will reject
            }
          })
          .on("exit", (code: number, signal: string) => {
            this.pewpewRunning = false;
            this.pewpewEnd = Date.now();

            // Determine the exit reason and appropriate message
            let message: string;
            let logLevel: LogLevel;
            let shouldResolve = false;
            let statusError: string | undefined;

            if (code === 0) {
              // Normal completion
              message = "pewpew completed successfully";
              logLevel = LogLevel.DEBUG;
              shouldResolve = true;
            } else if (code === 2) {
              // Provider ended early
              statusError = message = "Test ended early - a provider exhausted before expected duration";
              logLevel = LogLevel.WARN;
              shouldResolve = true; // Not a fatal error, test ran but provider exhausted early
            } else if (code === 3) {
              // Logger killed the test
              statusError = message = "Test killed early by logger - a logger reached its limit";
              logLevel = LogLevel.WARN;
              shouldResolve = true; // Not a fatal error, test ran but was stopped by logger
            } else if (code === 130 || signal === "SIGINT") {
              // User interrupted with Ctrl-C
              statusError = message = "Test interrupted by user (Ctrl-C)";
              logLevel = LogLevel.WARN;
              shouldResolve = true; // User-initiated stop, not an error
            } else if (code !== null && code !== 0) {
              // Other error codes
              statusError = message = `pewpew exited with error code ${code}`;
              logLevel = LogLevel.ERROR;
              shouldResolve = false;
            } else {
              // Unknown exit condition
              statusError = message = `pewpew exited with code ${code} and signal ${signal}`;
              logLevel = LogLevel.ERROR;
              shouldResolve = false;
            }

            // Add error to status if needed
            if (statusError) {
              this.ppaasTestStatus.errors = [...(this.ppaasTestStatus.errors || []), statusError];
            }

            this.log(message, logLevel);

            if (shouldResolve) {
              resolve();
            } else {
              reject(message);
            }

            this.pewpewProcess = undefined;
            // Don't end pewpewOutStream/pewpewErrorStream here. "exit" can fire before stdout/stderr reach EOF, and
            // ending them early truncates the log and throws ERR_STREAM_WRITE_AFTER_END on the last piped write.
            // pipe() ends each file stream when its source ends, and a restart waits for them to close before
            // appending the next run's output.
          });
          this.pewpewProcess = pewpewProcess;
          // To Splunk and S3. pipe() ends both files once pewpew's stdout and stderr are drained
          pipeChildOutput(pewpewProcess, { stdout: pewpewOutStream, stderr: pewpewErrorStream });
          // We want pewpew to die if we die. It's better to restart the test than to have an orphaned process that isn't being uploaded to s3
          // pewpewProcess.unref(); // Allows the parent (this) to exit without waiting for pewpew to exit
          this.log(`Removing Start Test Message from queue ${this.testMessage.receiptHandle}`, LogLevel.DEBUG);
          this.testMessage.deleteMessageFromQueue().catch((error) =>
            this.log(`Could not remove Start Test message from from queue: ${this.testMessage.receiptHandle}`, LogLevel.ERROR, error)
          );
        });
        const promises = [pewpewPromise, this.pollAndUploadResults(), this.pollCommunications()];
        try {
          await Promise.all(promises);
          if (!this.stopCalled && (Date.now() < this.testEnd - 60000) && !this.testMessage.bypassParser) {
            // If we're less than a minute before what should be the end and we exited gracefully, log it
            const message = "Pewpew exited gracefully early without stop being called. Check the loggers and providers.";
            this.ppaasTestStatus.errors = [...(this.ppaasTestStatus.errors || []), message];
            this.log(message, LogLevel.DEBUG);
          }
        } catch (error: unknown) {
          if (!this.stopCalled && this.testMessage.restartOnFailure && Date.now() > minTimeForRetry && (this.testMessage.bypassParser || Date.now() < this.testEnd)) {
            // log it, but continue
            const errorMessage = `launch test error: ${error instanceof Error ? error.message : error}, restartOnFailure: ${this.testMessage.restartOnFailure}`;
            this.log(errorMessage, LogLevel.WARN, error);
            // Send error communications message
            this.ppaasTestStatus.errors = [...(this.ppaasTestStatus.errors || []), errorMessage];
            await Promise.all([
              this.sendTestStatus(MessageType.TestError),
              this.writeTestStatus() // write error status
            ]);
            if (this.pewpewRunning) {
              // Call stop and wait to restart
              await this.internalStop();
              // eslint-disable-next-line require-await
              await poll(async (): Promise<boolean | undefined> => {
                return !this.pewpewProcess || !this.pewpewRunning;
              }, 5000, (errMsg: string) => `${errMsg} Could not stop PewPew. Can't restartOnFailure`);
            }
            if (this.uploadRunning) {
              // Wait for it to finish
              // eslint-disable-next-line require-await
              await poll(async (): Promise<boolean> => {
                return !this.uploadRunning;
              }, this.testMessage.bucketSizeMs + 5000, (errMsg: string) => `${errMsg} pollAndUploadResults never completed. Can't restartOnFailure`);
            }
            if (this.communicationsRunning) {
              // Wait for it to finish
              // eslint-disable-next-line require-await
              await poll(async (): Promise<boolean> => {
                return !this.communicationsRunning;
              }, this.testMessage.bucketSizeMs + 5000, (errMsg: string) => `${errMsg} pollCommunications never completed. Can't restartOnFailure`);
            }
            if (this.testMessage.bypassParser || Date.now() < this.testEnd) {
              // If we're still less than the end after all the waits restart.
              pewpewRestart = true;
            }
          } else {
            // We're either still running, we don't have restart, we haven't run long enough, or too long. Throw away
            if (!this.stopCalled && this.testMessage.restartOnFailure && Date.now() < minTimeForRetry) {
              this.ppaasTestStatus.errors = [...(this.ppaasTestStatus.errors || []), `pewpew did not run for at least ${MIN_RUNTIME_FOR_RETRY / 1000} seconds. Test ran for ${Math.round((Date.now() - this.startTime.getTime()) / 1000)} seconds.`];
            }
            throw error;
          }
        }
        // Keep trying while we're not running, we haven't had stop called, we are supposed to restart, we've run for a minimum amount of time and we shouldn't be done
        this.iteration++;
      } while (!this.pewpewRunning && !this.uploadRunning && !this.communicationsRunning && !this.stopCalled && this.testMessage.restartOnFailure && pewpewRestart);
      // this is exiting gracefully
      // Send finished communications message and update teststatus
      this.ppaasTestStatus.status = TestStatus.Finished;
      this.ppaasTestStatus.endTime = this.pewpewEnd ? this.pewpewEnd + SPLUNK_FORWARDER_EXTRA_TIME : Date.now(); // Extra time for the splunk agent to write
      await Promise.all([
        this.sendTestStatus(MessageType.TestFinished),
        this.writeTestStatus() // Final write
      ]);
    } catch (error: unknown) {
      const errorMessage = `launch test error: ${error instanceof Error ? error.message : error}`;
      this.ppaasTestStatus.errors = [...(this.ppaasTestStatus.errors || []), errorMessage];
      this.log(errorMessage, LogLevel.WARN, error);
      try {
        await this.internalStop();
      } catch (err) {
        this.log("Could not stop the pewpew process", LogLevel.WARN, err);
      }
      // Send failed communications message and update teststatus
      this.ppaasTestStatus.status = TestStatus.Failed;
      this.ppaasTestStatus.endTime = this.pewpewEnd ? this.pewpewEnd + SPLUNK_FORWARDER_EXTRA_TIME : Date.now(); // Extra time for the splunk agent to write
      await Promise.all([
        this.sendTestStatus(MessageType.TestFailed),
        this.writeTestStatus() // Final write
      ]);
      throw error;
    } finally {
      // Let us scale back in
      await this.deleteTestScalingMessage();
      // Clean up local files
      await this.cleanup().catch((error) => this.log("Could not cleanup local files", LogLevel.WARN, error));
    }
  }

  protected async internalStop (): Promise<void> {
    // The exit command itself will set this back to undefined
    if (this.pewpewProcess && this.pewpewRunning) {
      try {
        this.log(`Stopping pewpew process with SIGINT ${this.pewpewProcess.pid}`, LogLevel.INFO);
        const intResult = this.pewpewProcess.kill("SIGINT"); // We be nice to them if they be nice to us.
        this.log(`pewpew process SIGINT result: ${intResult}`, intResult ? LogLevel.DEBUG : LogLevel.WARN);
        // Poll for the process to stop.
        // eslint-disable-next-line require-await
        await poll(async (): Promise<boolean | undefined> => {
          return !this.pewpewProcess || !this.pewpewRunning;
        }, KILL_MAX_WAIT, (errMsg: string) => `${errMsg} SIGINT did not stop pewpew. We gave it a chance, now it's personal.`)
        .catch((error) => this.log("SIGINT did not stop pewpew", LogLevel.WARN, error));
        if (this.pewpewProcess && this.pewpewRunning) {
          await this.internalKill();
        } else {
          this.log("pewpew process stopped with SIGINT", LogLevel.INFO);
        }
      } catch (error) {
        this.log(`Caught error stopping pewpew ${error}`, LogLevel.WARN, error);
      }
    } else {
      this.log("Stop called with no pewpew process", LogLevel.DEBUG);
    }
  }

  protected async internalKill (): Promise<void> {
    // The exit command itself will set this back to undefined
    if (this.pewpewProcess && this.pewpewRunning) {
      try {
        this.log(`Stopping pewpew process with SIGKILL ${this.pewpewProcess.pid}`, LogLevel.WARN);
        const killResult = this.pewpewProcess.kill("SIGKILL"); // We gave it a chance, now it's personal.
        this.log(`pewpew process SIGKILL result: ${killResult}`, LogLevel.WARN);
        // Poll for the process to stop.
        // eslint-disable-next-line require-await
        await poll(async (): Promise<boolean | undefined> => {
          return !this.pewpewProcess || !this.pewpewRunning;
        }, KILL_MAX_WAIT)
        .catch((error) => this.log("SIGKILL did not stop pewpew", LogLevel.ERROR, error));
      } catch (error) {
        this.log(`Caught error killing pewpew ${error}`, LogLevel.ERROR, error);
      }
    } else {
      this.log("Kill called with no pewpew process", LogLevel.DEBUG);
    }
  }

  // Public version to tell from when it's called internally
  /**
   * Stops the currently running test (if running). Does nothing if it's stopped
   * @param killTest {boolean} Optional: If true, a SIGKILL is immediately sent rather than a SIGINT
   * @returns {Promise<void>}
   */
  public async stop (killTest?: boolean, userId?: string): Promise<void> {
    this.stopCalled = true;
    const changelogEntry = `Received ${killTest ? "KillTest" : "StopTest"} request${userId ? ` by ${userId}` : ""}`;
    this.ppaasTestStatus.changelogs = [...(this.ppaasTestStatus.changelogs || []), changelogEntry];
    await this.writeTestStatus();
    return killTest ? this.internalKill() : this.internalStop();
  }

  /**
   * Cleans up all local files created during the test run
   * Removes the test directory immediately (await)
   * Schedules log file deletion after splunkForwarderExtraTime (fire-and-forget)
   * Set splunkForwarderExtraTime to 0 or negative to delete log files immediately
   * @param splunkForwarderExtraTime Optional override for SPLUNK_FORWARDER_EXTRA_TIME (milliseconds)
   * @returns {Promise<void>}
   */
  protected async cleanup (splunkForwarderExtraTime: number = SPLUNK_FORWARDER_EXTRA_TIME * 3): Promise<void> {
    // Clean up test directory immediately - we need this space back now
    if (this.localPath) {
      try {
        await rimraf(this.localPath);
        this.log(`Successfully cleaned up test directory: ${this.localPath}`, LogLevel.DEBUG);
      } catch (error) {
        // Log but don't throw - cleanup failures shouldn't fail the test
        this.log(`Failed to clean up test directory: ${this.localPath}`, LogLevel.WARN, error);
      }
    }

    if (SPLUNK_LOGS_CLEANUP) {
      // Schedule log file cleanup after Splunk has time to ingest (fire-and-forget)
      // Don't await - we don't want to block the agent from picking up the next test
      const logFilesToClean: string[] = [];
      if (this.pewpewStdOutS3File?.localFilePath) {
        logFilesToClean.push(this.pewpewStdOutS3File.localFilePath);
      }
      if (this.pewpewStdErrS3File?.localFilePath) {
        logFilesToClean.push(this.pewpewStdErrS3File.localFilePath);
      }

      if (logFilesToClean.length > 0) {
        const deleteLogFiles = async () => {
          await Promise.all(logFilesToClean.map(async (logFile) => {
            try {
              await rimraf(logFile);
              this.log(`Successfully cleaned up log file: ${logFile}`, LogLevel.DEBUG);
            } catch (error) {
              this.log(`Failed to clean up log file: ${logFile}`, LogLevel.WARN, error);
            }
          }));
          this.log("Log file cleanup complete", LogLevel.DEBUG);
        };

        if (splunkForwarderExtraTime > 0) {
          // Sleep first, then delete (fire-and-forget)
          this.log(`Scheduling log file cleanup in ${splunkForwarderExtraTime}ms for Splunk ingestion`, LogLevel.DEBUG, { logFilesToClean });
          sleep(splunkForwarderExtraTime).then(deleteLogFiles).catch((error) => {
            this.log("Error during scheduled log file cleanup", LogLevel.WARN, error);
          });
        } else {
          // Delete immediately (fire-and-forget)
          this.log(`Deleting log files immediately (splunkForwarderExtraTime <= 0: ${splunkForwarderExtraTime})`, LogLevel.DEBUG, { logFilesToClean });
          deleteLogFiles().catch((error) => {
            this.log("Error during immediate log file cleanup", LogLevel.WARN, error);
          });
        }
      }
    }

    this.log("Cleanup initiated", LogLevel.DEBUG);
  }

  /** * Polls for the results file then uploads it every minute ** */
  protected async pollAndUploadResults (): Promise<void> {
    this.uploadRunning = true;
    try {
      let pewpewResultsFilename: string;
      if (versionGreaterThan(this.testMessage.version, VERSION_SPECIFIC_RESULTS_FILE)) {
        pewpewResultsFilename = createStatsFileName(this.testMessage.testId, this.iteration);
        this.log(`Checking for results file: ${pewpewResultsFilename}`, LogLevel.DEBUG);
        await poll(async (): Promise<boolean> => {
          const files = await fs.readdir(this.localPath);
          return files && files.includes(pewpewResultsFilename);
        }, this.resultsFileMaxWait, (errMsg: string) => `${errMsg} Could not find the pewpew results file: ${pewpewResultsFilename}`);
      } else {
        this.log(`Checking for results file in: ${this.localPath}`, LogLevel.DEBUG);
        pewpewResultsFilename = await poll(async (): Promise<string> => {
          const files = await fs.readdir(this.localPath);
          if (files) {
            // Ignore previous runs from restartOnFailure
            const jsonFiles = files.filter((file) => file.startsWith("stats-") && file.endsWith(".json") && !this.ppaasTestStatus.resultsFilename.includes(file)).sort();
            if (jsonFiles.length > 0) {
              return jsonFiles[jsonFiles.length - 1]; // We need to return the full joined path
            }
          }
          return "";
        }, this.resultsFileMaxWait, (errMsg: string) => `${errMsg} Could not find the pewpew results file in: ${this.localPath}`);
      }
      // If we never get results we can throw here, but otherwise should swallow it until we're done and upload the final results
      this.ppaasTestStatus.resultsFilename.push(pewpewResultsFilename); // Save it in case we have restartOnFailure
      this.pewpewResultsS3File = new PpaasS3File({
        filename: pewpewResultsFilename,
        s3Folder: this.testMessage.s3Folder,
        localDirectory: this.localPath,
        publicRead: true
      });
      this.log(`${this.testMessage.yamlFile} New Result File Found: ${pewpewResultsFilename}`, LogLevel.INFO, { pewpewResultsFilename });
      // Send status communications message and update teststatus
      this.ppaasTestStatus.status = TestStatus.Running;
      await Promise.all([
        this.sendTestStatus(),
        this.writeTestStatus()
      ]);

      let iteration = 0;
      // Initially we want them all to upload, so zero out the last upload time
      const yamlCreatedFiles: Map<string, PpaasS3File> = new Map<string, PpaasS3File>();
      // Keep running until the pewpew process ends, or we're more than the allowed overrage. Then upload everything regardless and exit
      while (this.pewpewRunning && (this.testMessage.bypassParser || (Date.now() < this.testEnd! + ALLOW_TEST_OVERAGE))) {
        const endLoop: number = Date.now() + this.testMessage.bucketSizeMs;
        try {
          this.log(`Polling PewPew Results. iteration: ${iteration++}`, LogLevel.DEBUG);
          // Only upload the file if it's changed. Only the results file should be public
          await this.pewpewResultsS3File.upload();
          if (iteration === 1) {
            this.log(`${this.testMessage.yamlFile} Result URL: ${this.pewpewResultsS3File.remoteUrl}`, LogLevel.INFO, { url: this.pewpewResultsS3File.remoteUrl });
          }
          await this.pewpewStdOutS3File!.upload();
          await this.pewpewStdErrS3File!.upload();

          // Check for additional files created in the localPath
          const foundFiles = await findYamlCreatedFiles(this.localPath, this.testMessage.yamlFile, this.testMessage.additionalFiles);
          if (foundFiles) {
            for (const foundFile of foundFiles) {
              if (!yamlCreatedFiles.has(foundFile)) {
                // Initially we want them all to upload, so zero out the last upload time
                const foundS3File: PpaasS3File = new PpaasS3File({
                  filename: foundFile,
                  s3Folder: this.testMessage.s3Folder,
                  localDirectory: this.localPath,
                  tags: s3.defaultTestExtraFileTags()
                });
                yamlCreatedFiles.set(foundFile, foundS3File);
              }
            }
          }
          // If we found additional files, upload them!
          if (yamlCreatedFiles.size > 0) {
            for (const s3File of yamlCreatedFiles.values()) {
              await s3File.upload();
            }
          }
          // Loggers can write to a file that was passed in (i.e. re-running a test). Only uploads if it's changed since we downloaded it
          for (const s3File of this.additionalS3Files || []) {
            await s3File.upload();
          }
          // If we are bypassing the config parser we need to constantly push out the endtimes if we are longer than an hour.
          if (this.testMessage.bypassParser && (Date.now() + TEN_MINUTES > this.ppaasTestStatus.endTime)) {
            this.ppaasTestStatus.endTime = this.testEnd = Date.now() + TEN_MINUTES;
          }
          // Send status communications message every loop
          await this.sendTestStatus();
          // Keep alive every loop
          await this.refreshTestScalingMessage();
        } catch (error) {
          this.log(`Polling PewPew Results Error. iteration: ${iteration}`, LogLevel.ERROR, error);
        }
        if (Date.now() < endLoop) {
          // Sleep up to testData.bucketSizeMs seconds for next bucket, but return early if pewpew isn't running
          // eslint-disable-next-line require-await
          await poll(async (): Promise<boolean> => {
            return !this.pewpewRunning || Date.now() > endLoop;
          }, endLoop - Date.now() + 5000) // Poll needs a duration, so 5 seconds longer than the poll should exit
          .catch((error) => this.log("Poll and Upload Loop Sleep failed", LogLevel.ERROR, error));
        }
      }
      this.log(`Polling PewPew Results Loop ended. this.running: ${this.pewpewRunning}`, LogLevel.DEBUG);

      // Test should be done or went over
      // Communications loop should stop the test
      if (this.pewpewRunning) {
        // Wait for the process to exit, but upload even if it doesn't stop
        try {
          // eslint-disable-next-line require-await
          await poll(async (): Promise<boolean | undefined> => {
            return !this.pewpewProcess || !this.pewpewRunning;
          }, 60000, (errMsg: string) => `${errMsg} PewPew never exited. Uploading final results anyway.`);
        } catch (error) {
          this.log("Pewpew never exited.", LogLevel.ERROR, error);
          // Send error communications message
          this.ppaasTestStatus.errors = [...(this.ppaasTestStatus.errors || []), "Pewpew never exited."];
          await this.sendTestStatus(MessageType.TestError);
        }
      }
      // pewpew has exited, but pipe() may still be writing its last output. Let the files close so the final upload has all of it
      if (!this.pewpewRunning && this.pewpewOutputStreams.length > 0
        && !await waitForStreamsClosed(this.pewpewOutputStreams, OUTPUT_CLOSE_TIMEOUT_MS)) {
        this.log(`pewpew output files did not close within ${OUTPUT_CLOSE_TIMEOUT_MS}ms, uploading them anyway`, LogLevel.WARN);
      }
      // Upload the final results. Only the results file should be public
      const fileUploads = [
        this.pewpewResultsS3File.upload(true, true),
        this.pewpewStdOutS3File!.upload(true, true),
        this.pewpewStdErrS3File!.upload(true, true)
      ];
      // If we found additional files, upload them!
      if (yamlCreatedFiles.size > 0) {
        for (const s3File of yamlCreatedFiles.values()) {
          fileUploads.push(s3File.upload(true, true));
        }
      }
      // Don't force these or we'd upload input files that never changed
      for (const s3File of this.additionalS3Files || []) {
        fileUploads.push(s3File.upload(false, true));
      }
      await Promise.all(fileUploads);
      if (this.pewpewRunning) {
        throw new Error("pollAndUploadResults exited, but pewpew still running");
      }
    } finally {
      this.uploadRunning = false;
    }
  }

  /** * Polls the communications queue for messages from the controller ** */
  protected async pollCommunications (): Promise<void> {
    this.communicationsRunning = true;
    log("Starting Communications Loop", LogLevel.DEBUG);
    try {
      let iteration = 0;
      // Keep running until the pewpew process ends, or we're more than the allowed overrage. Then upload everything regardless and exit
      while (this.pewpewRunning && (this.testMessage.bypassParser || (Date.now() < this.testEnd! + ALLOW_TEST_OVERAGE))) {
        this.log(`Polling PewPew Communications. iteration: ${iteration++}`, LogLevel.DEBUG);
        // Normally the getAnyMessageForController should take 20 seconds if there is no message in the queue.
        // If there are messages (even if they're not for us) it will return immediately. We should have a sleep time if we don't get a message
        let messageToHandle: PpaasS3Message | undefined;
        const endLoop: number = Date.now() + COMMUCATION_NO_MESSAGE_DELAY;
        try {
          messageToHandle = await PpaasS3Message.getMessage(this.ppaasTestId);
        } catch (error) {
          this.log("Error trying to get communications message", LogLevel.WARN, error);
          await sleep(5000);
        }
        if (messageToHandle) {
          this.log(`PewpewTest - New Communications message received at ${new Date()}: ${messageToHandle.messageType}`, LogLevel.DEBUG, messageToHandle.sanitizedCopy());
          // Process message and start a test
          try {
            switch (messageToHandle.messageType) {
              case MessageType.StopTest: {
                const stopData = messageToHandle.messageData as StopKillMessageData | undefined;
                this.log(`Received ${messageToHandle.messageType} for ${this.testMessage.testId}. Stopping test.`, LogLevel.INFO, { userId: stopData?.userId });
                // Call the external, not internal stop
                this.stop(false, stopData?.userId).catch(() => { /* logs automatically */ });
                this.log(`handleMessage Complete ${messageToHandle.messageType}`, LogLevel.DEBUG, messageToHandle);
                break;
              }
              case MessageType.KillTest: {
                const killData = messageToHandle.messageData as StopKillMessageData | undefined;
                this.log(`Received ${messageToHandle.messageType} for ${this.testMessage.testId}. Killing test.`, LogLevel.WARN, { userId: killData?.userId });
                this.stop(true, killData?.userId).catch(() => { /* logs automatically */ });
                this.log(`handleMessage Complete ${messageToHandle.messageType}`, LogLevel.DEBUG, messageToHandle);
                break;
              }
              case MessageType.UpdateYaml: {
                const updateData = messageToHandle.messageData as UpdateYamlMessageData | undefined;
                this.log(`Received ${messageToHandle.messageType} for ${this.testMessage.testId}. Updating Yaml.`, LogLevel.INFO, { userId: updateData?.userId });
                // Download the new file
                await this.yamlS3File.download();
                // Check and edit the new run time
                // Check the bypass parser.
                if (!this.testMessage.bypassParser) {
                  try {
                    const yamlParser: YamlParser = await YamlParser.parseYamlFile(this.yamlS3File.localFilePath, this.testMessage.envVariables);
                    const newRuntime = yamlParser.getTestRunTimeMn();
                    this.log(`${this.getYamlFile()} testRunTimeMn ${newRuntime}. Old testRunTimeMn ${this.testMessage.testRunTimeMn}.`, LogLevel.DEBUG);
                    if (newRuntime !== this.testMessage.testRunTimeMn && this.startTime) {
                      this.testMessage.testRunTimeMn = newRuntime;
                      this.testEnd = getEndTime(this.startTime.getTime(), this.testMessage.testRunTimeMn);
                      this.log(`${messageToHandle.messageType}: ${this.getYamlFile()} new testRunTimeMn ${newRuntime}. Updating.`, LogLevel.INFO,
                        { testRunTimeMn: this.testMessage.testRunTimeMn, startTime: this.startTime.getTime(), testEnd: this.testEnd });
                      this.ppaasTestStatus.endTime = this.testEnd;
                    }
                  } catch (error) {
                    const message: string = `Could not parse new yaml file ${this.getYamlFile()}`;
                    this.log(message, LogLevel.ERROR, error);
                    // Send error to communications queue
                    const errorMessage = new PpaasCommunicationsMessage({
                      testId: this.testMessage.testId,
                      messageType: MessageType.TestError,
                      messageData: { message, error }
                    });
                    errorMessage.send().catch((sendError) => this.log("Could not send error communications message to controller", LogLevel.WARN, sendError));
                  }
                }
                const updateChangelogEntry = `UpdateYaml received${updateData?.userId ? ` from ${updateData.userId}` : ""} at ${new Date().toISOString()}`;
                this.ppaasTestStatus.changelogs = [...(this.ppaasTestStatus.changelogs || []), updateChangelogEntry];
                await this.writeTestStatus();
                this.log(`handleMessage Complete ${messageToHandle.messageType}`, LogLevel.DEBUG, messageToHandle);
                break;
              }
              default:
                this.log(`The agent cannot handle messages of this type at this time. Removing from queue: ${messageToHandle.messageType}`, LogLevel.WARN, messageToHandle.sanitizedCopy());
                break;
            }
            await messageToHandle.deleteMessageFromS3();
          } catch (error) {
            this.log("Error handling message", LogLevel.ERROR, error, messageToHandle && messageToHandle.sanitizedCopy());
            // Report to Controller
            messageToHandle = undefined;
          }
        } else {
          this.log(`No message received at ${new Date()}`, LogLevel.DEBUG);
        }
        if (Date.now() < endLoop) {
          // PpaasS3Message.getMessage() is instant so we want to sleep until we need to recheck.
          // Sleep up to COMMUCATION_NO_MESSAGE_DELAY seconds for next check, but return early if pewpew isn't running
          // eslint-disable-next-line require-await
          await poll(async (): Promise<boolean> => {
            return !this.pewpewRunning || Date.now() > endLoop;
          }, endLoop - Date.now() + 5000) // Poll needs a duration, so 5 seconds longer than the poll should exit
          .catch((error) => this.log("Communications Loop Sleep failed", LogLevel.ERROR, error));
        }
      }
      this.log(`Polling PewPew Communications Loop ended. this.running: ${this.pewpewRunning}`, LogLevel.DEBUG);

      // Test should be done or went over
      // Stop the test
      if (this.pewpewRunning) {
        try {
          // Send error communications message
          const errorMessage = `Pewpew still running after estimated end time: ${this.testEnd}. Stopping Test`;
          this.log(errorMessage, LogLevel.WARN, { testEnd: this.testEnd });
          this.ppaasTestStatus.errors = [...(this.ppaasTestStatus.errors || []), errorMessage];
          await Promise.all([
            this.sendTestStatus(MessageType.TestError),
            this.writeTestStatus(),
            this.internalStop()
          ]);
        } catch (err) {
          this.log("Could not stop the pewpew process", LogLevel.ERROR, err);
        }
        // Keep trying to check and kill the pewpew process?
        while (this.pewpewProcess && this.pewpewRunning) {
          try {
            // Send error communications message
            const errorMessage = `Pewpew still running after estimated end time: ${this.testEnd}. Stopping Test`;
            this.log(errorMessage, LogLevel.ERROR, { testEnd: this.testEnd });
            await this.internalStop();
            if (this.pewpewRunning) {
              await sleep(10000);
            }
          } catch (err) {
            this.log("Could not stop the pewpew process", LogLevel.ERROR, err);
          }
        }
      }
    } finally {
      this.communicationsRunning = false;
    }
  }
}
