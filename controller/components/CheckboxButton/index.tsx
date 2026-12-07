import Div from "../Div";
import React from "react";
import styled from "styled-components";

const CheckboxDiv = styled(Div)`
  flex-flow: row wrap;
  border: 1;
`;
const Label = styled.label`
  display: inline-block;
  box-sizing: border-box;
  border-radius: var(--radius-sm);
  height: 32px;
  min-width: 44px;
  padding: 0 10px;
  margin-right: 6px;
  line-height: 30px;
  font-size: 12.5px;
  font-weight: 600;
  text-align: center;
  cursor: pointer;
`;
const Input = styled.input`
  display: none!important;
  display: inline-block;
  border-radius: 6px;
  height: 40px;
  width: 30px;
  margin-right: 3px;
  line-height: 40px;
  text-align: center;
  cursor: pointer;
`;

/** Props passed in by the parent object */
export interface CheckboxButtonProps {
  /** Id used in the checkbox, and the text of the checkbox if text not provided */
  id: string;
  value: boolean;
  /** Text in the checkbox. Id will beused if not provided */
  text?: string;
  onClick: (event: React.MouseEvent<HTMLInputElement | HTMLLabelElement, MouseEvent>) => void;
}

export const CheckboxButton = ({
  id,
  value,
  text,
  onClick
}: CheckboxButtonProps) => {
  // Quala chip (mockup .chip): selected is inverse, unselected is an outlined surface
  const style: React.CSSProperties = value
    ? { background: "var(--inverse-bg)", color: "var(--inverse-fg)", border: "1px solid var(--inverse-bg)" }
    : { background: "var(--surface)", color: "var(--ink-700)", border: "1px solid var(--border-strong)" };
  return (
    <CheckboxDiv>
      <Input id={id} type="checkbox" checked={value} onClick={onClick} onChange={() => {/* noop */}} style={style} />
      <Label style={style} htmlFor={id} data-testid={"checkbox-" + id} onClick={onClick}>{text || id}</Label>
    </CheckboxDiv>
  );
};

export default CheckboxButton;
