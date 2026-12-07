// Must reference the PpaasTestId file directly or we pull in stuff that won't compile on the client
import { API_TEST_STATUS, API_TEST_STATUS_FORMAT, PAGE_TEST_STATUS_FORMAT, TestData, TestManagerMessage } from "../../types";
import { Button, LinkButton } from "../LinkButton";
import { LogLevel, log } from "../../src/log";
import React, { JSX, useEffect, useState } from "react";
import axios, { AxiosResponse } from "axios";
import { formatPageHref, isTestManagerMessage } from "../../src/clientutil";
import Div from "../Div";
import { PpaasTestId } from "@fs/ppaas-common/dist/src/ppaastestid";
import { TestStatus } from "@fs/ppaas-common/dist/types";
import styled from "styled-components";

const TestsDiv = styled(Div)`
  flex: initial;
  ul {
    list-style: none;
    margin: 0.5rem 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: 100%;
  }
  /* A test per row: name and date, the test id button, then a status pill */
  li {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 14px;
    padding: 10px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background-color: var(--surface);
    text-align: left;
    transition: background-color .15s, border-color .15s;
  }
  li:hover {
    background-color: var(--hover-surface);
    border-color: var(--border-strong);
  }
  li > button, li > a {
    margin: 0;
  }
`;
const TestName = styled.span`
  font-weight: 600;
  color: var(--ink-900);
`;
const TestDate = styled.span`
  color: var(--ink-500);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
`;
const StatusPill = styled.span`
  margin-left: auto;
  padding: 2px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  background-color: var(--paper-2);
  color: var(--ink-700);
  font-size: 12px;
  font-weight: 600;
`;

interface TestIdData {
  testData: TestData;
  ppaasTestId: PpaasTestId;
}

// What this returns or calls from the parents
export interface TestListProps {
  tests: TestData[];
  /** If onClick is passed, that action will be taken rather than a link with an href */
  onClick?: (event: React.MouseEvent<HTMLButtonElement>, compareTest: TestData) => void;
}

// It's own data that will redraw the UI on changes
export interface TestListState {
  tests: TestData[];
  notFoundList: string[];
}

export const TestsList = ({
  tests, onClick
}: TestListProps) => {
  const defaultState: TestListState = {
    tests,
    notFoundList: []
  };
  const [state, setState] = useState(defaultState);

  const updateStatus = (testId: string, status: TestStatus) => setState((oldState: TestListState) => {
    const oldTests: TestData[] = oldState.tests;
    const testData = oldTests.find((eachTest) => eachTest.testId === testId);
    if (testData) {
      testData.status = status;
    }
    return { ...oldState, tests: oldTests };
  });
  useEffect(() => state.tests.forEach((testData: TestData, _index: number) => {
    const addToNotFound = (testId: string) => {
      // Add the testId to the not found list so we don't keep trying
      setState((oldState: TestListState) => {
        const { notFoundList, ...rest }: TestListState = oldState;
        if (!notFoundList.includes(testId)) { notFoundList.push(testId); }
        return { ...rest, notFoundList };
      });
      updateStatus(testId, TestStatus.Unknown);
    };
    // If we're unknown and haven't checked yet
    if (testData.status === TestStatus.Unknown && !state.notFoundList.includes(testData.testId)) {
      log("Checking " + testData.testId, LogLevel.DEBUG, { testData, notFoundList: state.notFoundList });
      updateStatus(testData.testId, TestStatus.Checking);
      axios.get(formatPageHref(API_TEST_STATUS_FORMAT(testData.testId)))
      .then((response: AxiosResponse) => {
        log("Checked " + testData.testId, LogLevel.DEBUG, { status: response.status, data: response.data });
        if (response.status === 200) {
          if (!isTestManagerMessage(response.data)) {
            const errorString = API_TEST_STATUS + " did not return a TestManagerMessage object";
            log(errorString, LogLevel.WARN, response.data);
            throw new Error(errorString);
          }
          const testManagerMessage: TestManagerMessage = response.data;
          if (testManagerMessage.message === `${TestStatus.Unknown}`) {
            addToNotFound(testData.testId);
          } else {
            updateStatus(testData.testId, testManagerMessage.message as TestStatus);
          }
        } else {
          addToNotFound(testData.testId);
        }
      }).catch((error) => {
        log("Error getting teststatus for testId " + testData.testId, LogLevel.WARN, error);
        addToNotFound(testData.testId);
      });
    }
  }), tests); // Only retrigger useEffect on new tests coming in, not changes to the current state.tests

  const additionalFileJsx: JSX.Element[] = tests
    .map((testData: TestData) => ({ testData, ppaasTestId: PpaasTestId.getFromTestId(testData.testId)}))
    .map((testIdData: TestIdData) => (
      <li key={testIdData.ppaasTestId.testId}>
        <TestName>{testIdData.ppaasTestId.yamlFile}</TestName>
        <TestDate>{testIdData.ppaasTestId.date.toLocaleString()}</TestDate>
        {onClick
          ? <Button name={testIdData.ppaasTestId.testId} onClick={(event) => onClick(event, testIdData.testData)}>
              {testIdData.ppaasTestId.testId}
            </Button>
          : <LinkButton name={testIdData.ppaasTestId.testId} href={PAGE_TEST_STATUS_FORMAT(testIdData.ppaasTestId.testId)}>
              {testIdData.ppaasTestId.testId}
            </LinkButton>}
        <StatusPill>{testIdData.testData.status}</StatusPill>
      </li>
    ));
  return (
    <React.Fragment>
      {additionalFileJsx.length > 0 && <TestsDiv><ul>{additionalFileJsx}</ul></TestsDiv>}
    </React.Fragment>
  );
};

export default TestsList;
