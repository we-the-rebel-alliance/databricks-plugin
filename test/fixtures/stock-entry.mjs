// Loads the built plugin as stock OpenCode does, with no conformance host-execution callback, so spending plans use the
// plugin-local authority on the embedded 2.6.7 host. The real embedded host, tool and RPC doors remain in charge.
import plugin from "../../dist/index.js"

export default {
  id: plugin.id,
  setup: (ctx) => plugin.setup(ctx),
}
