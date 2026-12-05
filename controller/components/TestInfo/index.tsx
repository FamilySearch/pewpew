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
import { Button, LinkButton, defaultButtonTheme } from "../LinkButton";
import { Column, Div, DivRight } from "../Div";
import { Danger, Info, Success } from "../Alert";
import { LogLevel, log } from "../../src/log";
import React, { useState } from "react";
import axios, { AxiosResponse } from "axios";
import { formatError, formatPageHref, isTestManagerMessage } from "../../src/clientutil";
import { H3 } from "../Headers";
import { TestStatus } from "@fs/ppaas-common/dist/types";
import styled from "styled-components";
import { useRouter } from "next/router";

const StopTestButton = styled.button`
  font-size: 14px;
  font-weight: 600;
  width: 200px;
  height: 44px;
  text-align: center;
  margin: 10px;
  /* Quala danger button */
  color: var(--on-accent);
  background-color: var(--bad);
  border: 1px solid var(--bad);
  border-radius: var(--radius-sm);
  cursor: pointer;
  &:hover {
    filter: brightness(1.08);
  }
`;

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

  /** Is our test in a created or running state */
  const testIsRunning: boolean = testData.status === TestStatus.Created || testData.status === TestStatus.Running;
  const testIsScheduled: boolean = testData.status === TestStatus.Scheduled && testData.startTime > Date.now();
  /** If we have a lastUpdated and it hasn't been updated in 3 minutes, color it red */
  const lastUpdatedStyle: React.CSSProperties = testIsRunning && testData.lastUpdated !== undefined
      && new Date(testData.lastUpdated).getTime() < (Date.now() - 3 * 60 * 1000)
      ? { color: "var(--bad)", fontWeight: 600 }
      : {};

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

  return (
    <React.Fragment>
      <Div>
        <H3>Test Information</H3>
      </Div>
      <Div>
        <ul>
          <li key="startTime">Start Time: {new Date(testData.startTime).toLocaleString()}</li>
          {testData.endTime && <li key="endTime">End Time: {new Date(testData.endTime).toLocaleString()}</li>}
          <li key="testId">TestId: {testData.testId}</li>
          <li key="s3Folder">S3 Folder: {testData.s3Folder}</li>
          {testData.instanceId && <li key="instanceId">InstanceId: {testData.instanceId}</li>}
          {testData.hostname && <li key="hostname">Hostname: {testData.hostname}</li>}
          {testData.ipAddress && <li key="ipAddress">IPAddress: {testData.ipAddress}</li>}
          {testData.queueName && <li key="queueName">Test Queue: {testData.queueName}</li>}
          {testData.version && <li key="version">Pewpew Version: {testData.version}</li>}
          {testData.userId && <li key="userId">UserId: <a href={`mailto:${testData.userId}`} >{testData.userId}</a></li>}
          {testData.resultsFileLocation && testData.resultsFileLocation.map((resultsLocation: string, index: number) =>
            <li key={"resultsFileLocation" + index}><a href={resultsLocation} target="_blank">S3 Results Url{index > 0 ? ` ${index + 1}` : ""}</a></li>)}
          <li key="testStatus">Status: {testData.status === TestStatus.Created ? "Test Uploaded, Waiting for Agent" : testData.status}</li>
          {canDownloadTestFiles(authPermission, userId, testData.userId) && (state.downloadFiles && state.downloadFiles.length > 0
            ? <li key={"downloadFiles"}>
                <DivRight>Download Test Files</DivRight>
                <ul>
                  {state.downloadFiles.map((downloadFile: string, index: number) =>
                    <li key={"downloadFile" + index}><LinkButton href={API_DOWNLOAD_FORMAT(testData.testId, downloadFile)} theme={{ buttonFontSize: "1.2rem" }} data-testid="download-file-link">{downloadFile}</LinkButton></li>
                  )}
                </ul>
              </li>
            : <li key={"downloadFiles"}><Button onClick={onDownload} theme={{...defaultButtonTheme, buttonFontSize: "1.2rem"}} data-testid="download-files-button">Download Test Files</Button></li>)}
          {testData.lastUpdated && <li key="lastUpdated" style={lastUpdatedStyle}>Last Updated: {new Date(testData.lastUpdated).toLocaleString()}</li>}
        </ul>
      </Div>
      <Div>
      <LinkButton theme={{ buttonFontSize: "1.25rem", buttonWidth: "200px", buttonHeight: "50px", buttonMargin: "10px" }} href={PAGE_START_TEST_FORMAT(testData.testId)}>Rerun Test</LinkButton>
      {(testIsRunning || testIsScheduled) && <>
        <LinkButton theme={{ buttonFontSize: "1.25rem", buttonWidth: "200px", buttonHeight: "50px", buttonMargin: "10px" }} href={PAGE_TEST_UPDATE_FORMAT(testData.testId)}>Update Yaml File</LinkButton>
        {testIsRunning && <StopTestButton onClick={onClick} value={testData.testId}>{state.killTest ? "Kill" : "Stop"} Test</StopTestButton>}
        {testIsScheduled && <StopTestButton onClick={(e: React.MouseEvent<HTMLButtonElement, MouseEvent>) => onClick(e, true)} value={testData.testId}>Delete Schedule</StopTestButton>}
      </>}
      </Div>
      {state.message && <Success>{state.message}{state.messageId && <><br/>MessageId: {state.messageId}</>}</Success>}
      {state.error && <Danger>Error: {state.error}</Danger>}
      {testData.changelogs && testData.changelogs.length > 0 && <Info>
        <Column>
        Test Activity Log
        <ul>
          {testData.changelogs.map((entry: string, index: number) => <li key={"changelog" + index}>{entry}</li>)}
        </ul>
        </Column>
      </Info>}
    </React.Fragment>
  );
};

export default TestInfo;
