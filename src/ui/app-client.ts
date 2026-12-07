import { UI_APP_ACTIONS_SCRIPT } from "./app-actions.js";
import { UI_APP_EVENTS_SCRIPT } from "./app-events.js";
import { UI_APP_STATE_SCRIPT } from "./app-state.js";
import { UI_APP_VIEWS_SCRIPT } from "./app-views.js";

export const UI_APP_SCRIPT_HEAD = [
  UI_APP_STATE_SCRIPT,
  UI_APP_ACTIONS_SCRIPT,
  UI_APP_VIEWS_SCRIPT,
].join("\n\n");

export const UI_APP_SCRIPT_TAIL = UI_APP_EVENTS_SCRIPT;
