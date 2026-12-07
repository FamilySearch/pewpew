import styled from "styled-components";

// Quala type scale: page title 24px/650, section 17px/600, card title 15px/600
const H1 = styled.h1`
  font-size: 24px;
  font-weight: 650;
  line-height: 1.25;
  margin: 1rem 0 0.75rem 0;
  text-align: center;
`;

const H2 = styled.h2`
  font-size: 17px;
  font-weight: 600;
  line-height: 1.3;
  margin: .75rem 0 0.5rem 0;
  text-align: center;
`;

const H3 = styled.h3`
  font-size: 15px;
  font-weight: 600;
  line-height: 1.35;
  margin: .5rem 0 0.25rem 0;
  text-align: center;
`;

export { H1, H2, H3 };
