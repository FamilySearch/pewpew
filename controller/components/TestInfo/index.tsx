import {
  API_DOWNLOAD,
  API_DOWNLOAD_FORMAT,
  API_SCHEDULE,
  API_SCHEDULE_FORMAT,
  API_STOP,
  API_STOP_FORMAT,
  AuthPermission,
  PAGE_CALENDAR,
  PAGE_START_TEST_FORMAT,
  PAGE_TEST_UPDATE_FORMAT,
  TestData,
  TestManagerMessage
} from "../../types";
import { ActionButton, Button, LinkButton, defaultButtonTheme } from "../LinkButton";
import { Danger, Info, Success } from "../Alert";
import { LogLevel, log } from "../../src/log";
import React, { useEffect, useState } from "react";
import axios, { AxiosResponse } from "axios";
import { formatError, formatPageHref, isTestManagerMessage } from "../../src/clientutil";
import { Column } from "../Div";
import { H3 } from "../Headers";
import { TestStatus } from "@fs/ppaas-common/dist/types";
import styled from "styled-components";
import { useRouter } from "next/router";

const InfoCard = styled.section`
  width: 100%;
  box-sizing: border-box;
  margin: 8px 0 12px;
  padding: 16px 20px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background-color: var(--surface);
  text-align: left;
`;

const CardHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin-bottom: 14px;
  h3 {
    margin: 0;
  }
`;

type Tone = "running" | "waiting" | "scheduled" | "done" | "failed" | "neutral";
const TONES: Record<Tone, { fg: string; bg: string; border: string; bar: string }> = {
  running: { fg: "var(--euc-700)", bg: "var(--euc-50)", border: "var(--euc-300)", bar: "var(--euc-500)" },
  waiting: { fg: "var(--warn-fg)", bg: "var(--warn-bg)", border: "var(--warn-border)", bar: "var(--warn-border)" },
  scheduled: { fg: "var(--ink-700)", bg: "var(--paper-2)", border: "var(--border-strong)", bar: "var(--ink-400)" },
  done: { fg: "var(--euc-700)", bg: "var(--euc-50)", border: "var(--euc-300)", bar: "var(--euc-600)" },
  failed: { fg: "var(--bad)", bg: "var(--bad-bg)", border: "var(--bad)", bar: "var(--bad)" },
  neutral: { fg: "var(--ink-700)", bg: "var(--paper-2)", border: "var(--border)", bar: "var(--ink-400)" }
};

const StatusBadge = styled.span<{ $tone: Tone }>`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid ${({ $tone }) => TONES[$tone].border};
  background-color: ${({ $tone }) => TONES[$tone].bg};
  color: ${({ $tone }) => TONES[$tone].fg};
  font-size: 12.5px;
  font-weight: 600;
  .status-label {
    font-weight: 500;
    opacity: 0.75;
  }
  &::before {
    content: "";
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background-color: currentColor;
  }
`;

const ProgressWrap = styled.div`
  margin-bottom: 16px;
`;

const ProgressMeta = styled.div`
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
  margin-bottom: 6px;
  font-size: 13px;
  color: var(--ink-600, var(--ink-500));
  strong {
    color: var(--ink-900);
    font-variant-numeric: tabular-nums;
  }
`;

const ProgressTrack = styled.div`
  height: 8px;
  border-radius: 999px;
  background-color: var(--border);
  overflow: hidden;
`;

const ProgressFill = styled.div<{ $tone: Tone; $percent: number; $indeterminate?: boolean }>`
  height: 100%;
  border-radius: inherit;
  background-color: ${({ $tone }) => TONES[$tone].bar};
  width: ${({ $percent, $indeterminate }) => ($indeterminate ? 35 : $percent)}%;
  transition: width 0.6s ease;
  ${({ $indeterminate }) => $indeterminate && `
    animation: test-progress-slide 1.4s ease-in-out infinite;
    @keyframes test-progress-slide {
      0% { margin-left: -35%; }
      100% { margin-left: 100%; }
    }
    @media (prefers-reduced-motion: reduce) {
      animation: none;
      margin-left: 0;
    }
  `}
`;

const Details = styled.dl`
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 0;
  margin: 0;
  font-size: 13.5px;
`;

const DetailLabel = styled.dt`
  padding: 8px 20px 8px 0;
  border-top: 1px solid var(--border);
  color: var(--ink-500);
  font-weight: 500;
`;

const DetailValue = styled.dd`
  margin: 0;
  padding: 8px 0;
  border-top: 1px solid var(--border);
  color: var(--ink-900);
  overflow-wrap: anywhere;
  &[data-mono="true"] {
    font-family: var(--mono);
    font-size: 12.5px;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li + li {
    margin-top: 6px;
  }
`;

const Actions = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 16px;
`;

const ActivityLog = styled.ul`
  margin: 8px 0 0;
  padding-left: 18px;
  font-size: 13px;
  li + li {
    margin-top: 4px;
  }
`;

export interface TestProgress {
  tone: Tone;
  /** 0-100. Meaningless when indeterminate. */
  percent: number;
  indeterminate: boolean;
  /** Short heading, e.g. "42%" */
  headline: string;
  /** Elapsed / remaining text */
  detail: string;
}

/** "1h 5m", "4m 12s", "9s" */
export const formatDuration = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) { return `${h}h ${m}m`; }
  if (m > 0) { return `${m}m ${s}s`; }
  return `${s}s`;
};

/**
 * Where a test is in its run. A running test's endTime is the agent's expected end, so elapsed over
 * (end - start) is the progress. Returns undefined when the status says nothing useful to draw.
 */
export const getTestProgress = (testData: TestData, now: number): TestProgress | undefined => {
  const { status, startTime, endTime } = testData;
  const hasWindow = endTime !== undefined && endTime > startTime;
  switch (status) {
    case TestStatus.Scheduled:
      return startTime > now
        ? { tone: "scheduled", percent: 0, indeterminate: false, headline: "Scheduled", detail: `Starts in ${formatDuration(startTime - now)}` }
        : { tone: "waiting", percent: 0, indeterminate: true, headline: "Starting", detail: "Waiting for an agent to pick up the test" };
    case TestStatus.Created:
      return { tone: "waiting", percent: 0, indeterminate: true, headline: "Queued", detail: "Waiting for an agent to pick up the test" };
    case TestStatus.Running: {
      const elapsed = Math.max(0, now - startTime);
      if (!hasWindow) {
        return { tone: "running", percent: 0, indeterminate: true, headline: "In progress", detail: `${formatDuration(elapsed)} elapsed` };
      }
      const total = endTime! - startTime;
      const percent = Math.min(100, Math.round((elapsed / total) * 100));
      return {
        tone: "running",
        percent,
        indeterminate: false,
        headline: `${percent}%`,
        detail: elapsed >= total ? `${formatDuration(elapsed)} elapsed · wrapping up` : `${formatDuration(elapsed)} elapsed · ${formatDuration(total - elapsed)} remaining`
      };
    }
    case TestStatus.Finished:
      return { tone: "done", percent: 100, indeterminate: false, headline: "100%", detail: hasWindow ? `Completed in ${formatDuration(endTime! - startTime)}` : "Completed" };
    case TestStatus.Failed:
      return { tone: "failed", percent: 100, indeterminate: false, headline: "Stopped", detail: hasWindow ? `Ended after ${formatDuration(endTime! - startTime)}` : "Ended early" };
    default:
      return undefined;
  }
};

const statusTone = (status: TestStatus): Tone => {
  switch (status) {
    case TestStatus.Running: return "running";
    case TestStatus.Created: return "waiting";
    case TestStatus.Scheduled: return "scheduled";
    case TestStatus.Finished: return "done";
    case TestStatus.Failed: return "failed";
    default: return "neutral";
  }
};

export interface TestInfoState {
  message: string | undefined;
  messageId: string | undefined;
  killTest: boolean | undefined;
  downloadFiles: string[] | undefined;
  error: any;
}

// What this returns or calls from the parents
export interface TestInfoProps {
  testData: TestData;
  authPermission?: AuthPermission;
  userId?: string | null;
}

interface TestInfoStorybookProps extends TestInfoProps {
  /** Export for storybook. DO NOT USE */
  message?: string;
  /** Export for storybook. DO NOT USE */
  messageId?: string;
  /** Export for storybook. DO NOT USE */
  killTest?: boolean;
  /** Export for storybook. DO NOT USE */
  downloadFiles?: string[];
  /** Export for storybook. DO NOT USE */
  error?: any;
}

/** Determines if a user can download test files based on their permissions and ownership.
 * Admins can download any test files. Non-admin users (User or ReadOnly) can download
 * test files they own (when userId matches testDataUserId). Users without at least
 * ReadOnly permission cannot download any test files.
 * @param authPermission The user's authentication permission level.
 * @param userId The ID of the user making the request.
 * @param testDataUserId The ID of the user who owns the test data.
 * @returns True if the user can download the test files, false otherwise.
*/
export const canDownloadTestFiles = (
  authPermission: AuthPermission | undefined,
  userId: string | null | undefined,
  testDataUserId: string | undefined
): boolean => {
  if (!authPermission || authPermission < AuthPermission.ReadOnly) { return false; }
  if (authPermission >= AuthPermission.Admin) { return true; }
  return !!(testDataUserId && userId === testDataUserId);
};

export const TestInfo = ({ testData, authPermission, userId, ...testInfoProps }: TestInfoStorybookProps) => {
  let doubleClickCheck: boolean = false;
  // The default states coming in from props is only so we can storybook them.
  const defaultState: TestInfoState = {
    message: testInfoProps.message || undefined,
    messageId: testInfoProps.messageId || undefined,
    killTest: testInfoProps.killTest || undefined,
    downloadFiles: testInfoProps.downloadFiles || undefined,
    error: testInfoProps.error || undefined
  };
  const [state, setState] = useState(defaultState);
  const updateState = (newState: Partial<TestInfoState>) => setState((oldState: TestInfoState) => ({ ...oldState, ...newState}));
  const router = useRouter();
  // Read after mount so the server render and hydration agree; ticks while the test is live
  const [now, setNow] = useState<number | undefined>(undefined);

  /** Is our test in a created or running state */
  const testIsRunning: boolean = testData.status === TestStatus.Created || testData.status === TestStatus.Running;
  const testIsScheduled: boolean = testData.status === TestStatus.Scheduled && testData.startTime > Date.now();
  /** If we have a lastUpdated and it hasn't been updated in 3 minutes, color it red */
  const lastUpdatedStyle: React.CSSProperties = testIsRunning && testData.lastUpdated !== undefined
      && new Date(testData.lastUpdated).getTime() < (Date.now() - 3 * 60 * 1000)
      ? { color: "var(--bad)", fontWeight: 600 }
      : {};
  useEffect(() => {
    setNow(Date.now());
    if (!(testIsRunning || testIsScheduled)) {
      return undefined;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [testIsRunning, testIsScheduled]);
  const progress = now === undefined ? undefined : getTestProgress(testData, now);

  const onClick = async (event: React.MouseEvent<HTMLButtonElement>, deleteSchedule?: boolean) => {
    event.preventDefault();
    if (doubleClickCheck) {
      return;
    }
    // Save the current state of killTest and use it
    const killTest = state.killTest;
    const action: string = deleteSchedule ? "Delete" : (killTest ? "Kill" : "Stop");
    try {
      doubleClickCheck = true;
      updateState({
        message: undefined,
        messageId: undefined,
        error: undefined
      });
      let confirmPrompt: string = `Are you sure you want to ${action} this test?`;
      if (killTest) {
        confirmPrompt += `\n\nThis will IMMEDIATELY kill the test and no results will be logged.
Only do this if you are sure you want to lose all final data.
The previous "Stop" will automatically send a "Kill" after a few minutes if pewpew has not exited.`;
      }
      const confirm: boolean = window.confirm(confirmPrompt);
      if (!confirm) { return; }
      const response: AxiosResponse = deleteSchedule
        ? await axios.delete(formatPageHref(API_SCHEDULE_FORMAT(testData.testId)))
        : await axios.put(formatPageHref(API_STOP_FORMAT(testData.testId, killTest)));
      if (!isTestManagerMessage(response.data)) {
        const errorString = (deleteSchedule ? API_SCHEDULE : API_STOP) + " did not return a TestManagerMessage object";
        log(errorString, LogLevel.WARN, response.data);
        throw new Error(errorString);
      }
      const json: TestManagerMessage = response.data;
      updateState({
        message: json?.message || action + " Sent",
        messageId: json?.messageId,
        killTest: !deleteSchedule ? true : undefined, // Toggle killTest on after we click Stop
        error: undefined
      });
      // Clear the message after 30 seconds or it never goes away
      setTimeout(() => updateState({
        message: undefined,
        messageId: undefined
      }), 30000);
      if (deleteSchedule) {
        const deleteUrl: string = PAGE_CALENDAR +  "?defaultDate=" + testData.startTime;
        await router.push(deleteUrl, formatPageHref(deleteUrl));
      }
    } catch (error) {
      log("onClick error", LogLevel.ERROR, error);
      updateState({
        message: undefined,
        messageId: undefined,
        error: formatError(error)
      });
    } finally {
      doubleClickCheck = false;
    }
  };

  const onDownload = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (doubleClickCheck) {
      return;
    }
    // Save the current state of killTest and use it
    try {
      doubleClickCheck = true;
      updateState({
        message: undefined,
        messageId: undefined,
        error: undefined
      });
      const response: AxiosResponse = await axios.get(formatPageHref(API_DOWNLOAD_FORMAT(testData.testId)));
      log("onDownload response", LogLevel.DEBUG, response.data);
      if (Array.isArray(response.data) && response.data.length > 0 && typeof response.data[0] === "string") {
        updateState({ downloadFiles: response.data });
        return;
      }
      if (!isTestManagerMessage(response.data)) {
        const errorString = API_DOWNLOAD + " did not return a TestManagerMessage object";
        log(errorString, LogLevel.WARN, response.data);
        throw new Error(errorString);
      }
      const json: TestManagerMessage | undefined = response.data; // Could also be an empty array
      updateState({
        error: json?.message || "Could not get files for download"
      });
      // Clear the message after 30 seconds or it never goes away
      setTimeout(() => updateState({
        error: undefined
      }), 30000);
    } catch (error) {
      log("onClick error", LogLevel.ERROR, error);
      updateState({
        message: undefined,
        messageId: undefined,
        error: formatError(error)
      });
      // Clear the message after 30 seconds or it never goes away
      setTimeout(() => updateState({
        error: undefined
      }), 30000);
    } finally {
      doubleClickCheck = false;
    }
  };

  const statusText = testData.status === TestStatus.Created ? "Test Uploaded, Waiting for Agent" : testData.status;
  const canDownload = canDownloadTestFiles(authPermission, userId, testData.userId);
  return (
    <React.Fragment>
      <InfoCard data-testid="test-info-card">
        <CardHeader>
          <H3>Test Information</H3>
          <StatusBadge $tone={statusTone(testData.status)} data-testid="test-status-badge"><span className="status-label">Status:</span> {statusText}</StatusBadge>
        </CardHeader>
        {progress && <ProgressWrap data-testid="test-progress">
          <ProgressMeta>
            <strong>{progress.headline}</strong>
            <span>{progress.detail}</span>
          </ProgressMeta>
          <ProgressTrack
            role="progressbar"
            aria-label="Test progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress.indeterminate ? undefined : progress.percent}
            aria-valuetext={`${progress.headline}, ${progress.detail}`}
          >
            <ProgressFill $tone={progress.tone} $percent={progress.percent} $indeterminate={progress.indeterminate} />
          </ProgressTrack>
        </ProgressWrap>}
        <Details>
          <DetailLabel>Start Time:</DetailLabel>
          <DetailValue>{new Date(testData.startTime).toLocaleString()}</DetailValue>
          {testData.endTime && <>
            <DetailLabel>End Time:</DetailLabel>
            <DetailValue>{new Date(testData.endTime).toLocaleString()}</DetailValue>
          </>}
          <DetailLabel>TestId:</DetailLabel>
          <DetailValue data-mono="true">{testData.testId}</DetailValue>
          <DetailLabel>S3 Folder:</DetailLabel>
          <DetailValue data-mono="true">{testData.s3Folder}</DetailValue>
          {testData.instanceId && <><DetailLabel>InstanceId:</DetailLabel><DetailValue data-mono="true">{testData.instanceId}</DetailValue></>}
          {testData.hostname && <><DetailLabel>Hostname:</DetailLabel><DetailValue data-mono="true">{testData.hostname}</DetailValue></>}
          {testData.ipAddress && <><DetailLabel>IPAddress:</DetailLabel><DetailValue data-mono="true">{testData.ipAddress}</DetailValue></>}
          {testData.queueName && <><DetailLabel>Test Queue:</DetailLabel><DetailValue>{testData.queueName}</DetailValue></>}
          {testData.version && <><DetailLabel>Pewpew Version:</DetailLabel><DetailValue>{testData.version}</DetailValue></>}
          {testData.userId && <><DetailLabel>UserId:</DetailLabel><DetailValue><a href={`mailto:${testData.userId}`}>{testData.userId}</a></DetailValue></>}
          {testData.resultsFileLocation && testData.resultsFileLocation.length > 0 && <>
            <DetailLabel>Results:</DetailLabel>
            <DetailValue>
              <ul>
                {testData.resultsFileLocation.map((resultsLocation: string, index: number) =>
                  <li key={"resultsFileLocation" + index}><a href={resultsLocation} target="_blank">S3 Results Url{index > 0 ? ` ${index + 1}` : ""}</a></li>)}
              </ul>
            </DetailValue>
          </>}
          {testData.lastUpdated && <>
            <DetailLabel style={lastUpdatedStyle}>Last Updated:</DetailLabel>
            <DetailValue style={lastUpdatedStyle}>{new Date(testData.lastUpdated).toLocaleString()}</DetailValue>
          </>}
          {canDownload && <>
            <DetailLabel>Files:</DetailLabel>
            <DetailValue>
              {state.downloadFiles && state.downloadFiles.length > 0
                ? <>
                    <div>Download Test Files</div>
                    <ul>
                      {state.downloadFiles.map((downloadFile: string, index: number) =>
                        <li key={"downloadFile" + index}><LinkButton href={API_DOWNLOAD_FORMAT(testData.testId, downloadFile)} theme={{ buttonMargin: "0" }} data-testid="download-file-link">{downloadFile}</LinkButton></li>
                      )}
                    </ul>
                  </>
                : <Button onClick={onDownload} theme={{ ...defaultButtonTheme, buttonMargin: "0" }} data-testid="download-files-button">Download Test Files</Button>}
            </DetailValue>
          </>}
        </Details>
        <Actions>
          <LinkButton theme={{ buttonMargin: "0" }} href={PAGE_START_TEST_FORMAT(testData.testId)}>Rerun Test</LinkButton>
          {(testIsRunning || testIsScheduled) && <>
            <LinkButton theme={{ buttonMargin: "0" }} href={PAGE_TEST_UPDATE_FORMAT(testData.testId)}>Update Yaml File</LinkButton>
            {testIsRunning && <ActionButton data-emphasis="danger" onClick={onClick} value={testData.testId}>{state.killTest ? "Kill" : "Stop"} Test</ActionButton>}
            {testIsScheduled && <ActionButton data-emphasis="danger" onClick={(e: React.MouseEvent<HTMLButtonElement, MouseEvent>) => onClick(e, true)} value={testData.testId}>Delete Schedule</ActionButton>}
          </>}
        </Actions>
      </InfoCard>
      {state.message && <Success>{state.message}{state.messageId && <><br/>MessageId: {state.messageId}</>}</Success>}
      {state.error && <Danger>Error: {state.error}</Danger>}
      {testData.changelogs && testData.changelogs.length > 0 && <Info>
        <Column>
          <strong>Test Activity Log</strong>
          <ActivityLog>
            {testData.changelogs.map((entry: string, index: number) => <li key={"changelog" + index}>{entry}</li>)}
          </ActivityLog>
        </Column>
      </Info>}
    </React.Fragment>
  );
};

export default TestInfo;
