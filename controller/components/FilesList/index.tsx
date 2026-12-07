import React, { JSX } from "react";
import { DeleteIcon } from "../Icons";
import Div from "../Div";
import { IconButton } from "../LinkButton";
import styled from "styled-components";

const FilesDiv = styled(Div)`
  flex: initial;
  ul {
    list-style: none;
    margin: 0.5rem 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  /* One file per row: name on the left, remove on the right */
  li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 4px 6px 4px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background-color: var(--paper-2);
    font-family: var(--mono);
    font-size: 12.5px;
    color: var(--ink-800);
    overflow-wrap: anywhere;
  }
`;

// What this returns or calls from the parents
export interface FileListProps {
  files: (File | string)[];
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
}

export const FilesList = ({
  files,
  onClick
}: FileListProps) => {
  const additionalFileJsx: JSX.Element[] = files.map((file: File | string) => (typeof file === "string") ? file : file.name)
    .map((filename: string) => <li key={filename}>{filename} <IconButton type="button" data-tone="danger" name={filename} onClick={onClick} title="Remove this File" aria-label={`Remove ${filename}`}><DeleteIcon /></IconButton></li>);
  return (
    <React.Fragment>
      {additionalFileJsx.length > 0 && <FilesDiv className="files-div"><ul>{additionalFileJsx}</ul></FilesDiv>}
    </React.Fragment>
  );
};

export default FilesList;
