import changeSet from "../change-set.mjs";
import { withDesktopFixtures } from "./desktop-change-set.mjs";

export default withDesktopFixtures(changeSet, ["thread-panels"]);
