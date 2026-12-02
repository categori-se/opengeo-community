import {FileAttachment} from "observablehq:stdlib";
export const publicSourceExamples = (await FileAttachment("../data/public-source-examples.json").json()).entries;
