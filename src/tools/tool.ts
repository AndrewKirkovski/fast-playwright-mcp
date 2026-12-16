import type * as playwright from 'playwright';
import type { z } from 'zod';
import type { ToolCapability } from '../../config.js';
import type { Context } from '../context.js';
import type { ToolSchema } from '../mcp/server.js';
import type { Response } from '../response.js';
import type { Tab } from '../tab.js';
import { parseWaitFor } from './wait-condition.js';
export type FileUploadModalState = {
  type: 'fileChooser';
  description: string;
  fileChooser: playwright.FileChooser;
};
export type DialogModalState = {
  type: 'dialog';
  description: string;
  dialog: playwright.Dialog;
};
export type ModalState = FileUploadModalState | DialogModalState;
export type Tool<
  Input extends z.ZodType = z.ZodType<unknown, z.ZodTypeDef, unknown>,
> = {
  capability: ToolCapability;
  /** Only register this tool when the configured browser is Chromium-based.
   *  Used by CDP-backed tools (cache/throttle) that have no Firefox/WebKit path. */
  chromiumOnly?: boolean;
  schema: ToolSchema<Input>;
  handle: (
    context: Context,
    params: z.output<Input>,
    response: Response
  ) => Promise<void>;
};

export type AnyTool = Tool<z.ZodTypeAny>;
export function defineTool<Input extends z.ZodType>(
  tool: Tool<Input>
): Tool<Input> {
  return tool;
}
export type TabTool<Input extends z.ZodType = z.ZodType> = {
  capability: ToolCapability;
  chromiumOnly?: boolean;
  schema: ToolSchema<Input>;
  clearsModalState?: ModalState['type'];
  handle: (
    tab: Tab,
    params: z.output<Input>,
    response: Response
  ) => Promise<void>;
};
export function defineTabTool<Input extends z.ZodType>(
  tool: TabTool<Input>
): Tool<Input> {
  return {
    ...tool,
    handle: async (context, params, response) => {
      const tab = context.currentTabOrDie();
      // Drop any notices left over from a prior partial run so this tool's
      // response only reflects its own selector resolution.
      tab.drainFrameNotices();
      const modalStates = tab.modalStates().map((state) => state.type);
      if (
        tool.clearsModalState &&
        !modalStates.includes(tool.clearsModalState)
      ) {
        response.addError(
          `Error: The tool "${tool.schema.name}" can only be used when there is related modal state present.\n` +
            tab.modalStatesMarkdown().join('\n')
        );
      } else if (!tool.clearsModalState && modalStates.length) {
        response.addError(
          `Error: Tool "${tool.schema.name}" does not handle the modal state.\n` +
            tab.modalStatesMarkdown().join('\n')
        );
      } else {
        if (!checkWaitFor(params, response)) {
          return;
        }
        try {
          return await tool.handle(tab, params, response);
        } finally {
          // Surface any "matched inside an iframe" notices accumulated during
          // selector resolution — for every selector-based tool, not just click.
          for (const note of tab.drainFrameNotices()) {
            response.addResult(note);
          }
        }
      }
    },
  };
}

// A bad `expectation.waitFor` must fail before the action, not after it.
function checkWaitFor(params: unknown, response: Response): boolean {
  const waitFor = (params as { expectation?: { waitFor?: string } } | undefined)
    ?.expectation?.waitFor;
  if (!waitFor) {
    return true;
  }
  try {
    parseWaitFor(waitFor);
    return true;
  } catch (error) {
    response.addError(error instanceof Error ? error.message : String(error));
    return false;
  }
}
