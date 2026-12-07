import Dropzone, { DropzoneInputProps, DropzoneRootProps} from "react-dropzone";
import Div from "../Div";
import styled from "styled-components";

const FileDiv = styled(Div)`
`;
const DropzoneDiv = styled(Div)`
  flex: 1 1 auto;
  height: 200px;
  width: 200px;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 22px;
  /* Quala drop zone (mockup .dz) */
  border: 1.5px dashed var(--control-border);
  border-radius: var(--radius);
  background-color: var(--paper);
  color: var(--ink-900);
  font-weight: 600;
  outline: none;
  transition: border-color .15s, background-color .15s;
  margin: 2em;
  &:hover, &:focus-visible {
    cursor: pointer;
    border-color: var(--euc-500);
    background-color: var(--euc-50);
  }
`;

// What this returns or calls from the parents
export interface DropFileProps {
  onDropFile: (filelist: File[]) => Promise<void> | void;
  /** Default: true */
  multiple?: boolean;
}

export const DropFile = ({ onDropFile, multiple = true }: DropFileProps) => {
  return (
    <FileDiv className="file-div">
      <Dropzone onDrop={onDropFile} multiple={multiple} >
        {({getRootProps, getInputProps}: {getRootProps: (props?: DropzoneRootProps) => DropzoneRootProps, getInputProps: (props?: DropzoneInputProps) => DropzoneInputProps }) => (
          // <section>
            <DropzoneDiv className="dropzone" {...getRootProps()} data-testid="dropzone">
              <input {...getInputProps()} data-testid="dropzone-file-input" />
              <p>Drop files here, or click to select files</p>
            </DropzoneDiv>
          // </section>
        )}
      </Dropzone>
    </FileDiv>
  );
};

export default DropFile;
