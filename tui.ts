import { Plugin } from "@opencode/plugin/tui"
import { formatReport } from "./format.js"
import { TokenUsage, type Report } from "./rpc.js"

/**
 * TUI part: `/tokens` (also in the command palette) fetches the report from the
 * server part over RPC and opens it in a dialog.
 */
export default Plugin.define({
  id: "token-usage.tui",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "token-usage.show",
          title: "Show token usage",
          description: "Token totals for the last hour, day, week, month, year, and all time",
          group: "Usage",
          enabled: () => true,
          palette: true,
          suggested: true,
          // `arguments` makes a typed `/tokens` + Enter dispatch this command
          // directly instead of being sent to the model as prompt text.
          slash: { name: "tokens", arguments: true },
          run: async () => {
            try {
              const report = (await context.client.rpc(TokenUsage).report({})) as Report
              // alert() opens synchronously; bump the active dialog so the 68-col
              // table has 82 content columns (medium only gives 54).
              const opened = context.ui.dialog.alert({ title: "Token usage", message: formatReport(report) })
              context.ui.dialog.set({ size: "large" })
              await opened
            } catch (error) {
              context.ui.toast.show({
                message: `Token usage failed: ${error instanceof Error ? error.message : String(error)}`,
                variant: "error",
              })
            }
          },
        },
      ],
    }))
  },
})
