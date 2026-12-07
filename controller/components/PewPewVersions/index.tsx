import React, { JSX } from "react";
import { Danger } from "../Alert";
import { Div } from "../Div";
import { Toaster }  from "../Toaster";
import styled from "styled-components";

/* Every option row in the start-test form shares this shape: a 12em label column, then the control at the same left edge, centred vertically */
const VersionDiv = styled(Div)`
  flex-flow: row wrap;
  justify-content: flex-start;
  align-items: center;
  min-height: 44px;
  padding: 0.35rem 1rem;
  text-align: left;
`;
const VersionDivLabel = styled(Div)`
  flex: 0 0 12em;
  justify-content: flex-start;
  align-items: center;
  text-align: left;
  padding: 0;
`;
const VersionDivSelect = styled(Div)`
  flex: 1;
  justify-content: flex-start;
  align-items: center;
  text-align: left;
  padding: 0;
`;

/** Props returned by getServerSideProps */
export interface VersionInitalProps {
  pewpewVersion: string;
  pewpewVersions: string[];
  latestPewPewVersion: string;
  loading: boolean;
  error: boolean;
}

/** Props passed in by the parent object */
export interface VersionProps extends VersionInitalProps {
  name?: string;
  onChange: (event: React.ChangeEvent<HTMLSelectElement>) => void;
}

export const PewPewVersions = ({
  name,
  pewpewVersion,
  onChange,
  latestPewPewVersion: latestPewPewTag,
  pewpewVersions = [],
  loading,
  error
}: VersionProps) => {
  // console.log("PewPewVersions state", { pewpewVersions, loading, error });
  let optionItems: JSX.Element[] | undefined;
  const toasterMessage: string = "IMPORTANT: Please configure your YAML properly!!! The latest version of Pewpew is set to: " + latestPewPewTag;
  if (pewpewVersions && pewpewVersions.length > 0) {
    optionItems = pewpewVersions.map((version: string) => (<option value={version} key={version}>{version}</option>));
  }
  return (
    <VersionDiv>
      <VersionDivLabel><label>PewPew Version </label></VersionDivLabel>
      {loading && <VersionDivSelect>Loading...</VersionDivSelect>}
      {!loading && !error && <VersionDivSelect><select name={name} data-testid="pewpew-version-select" value={pewpewVersion} onChange={onChange}>{optionItems} </select></VersionDivSelect>}
      {error && <VersionDivSelect><Danger>Could not load the current PewPew Versions</Danger></VersionDivSelect>}
      <Toaster id="toaster" message={toasterMessage}/>
    </VersionDiv>
  );
};

export default PewPewVersions;
