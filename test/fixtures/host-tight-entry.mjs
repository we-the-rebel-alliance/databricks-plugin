import plugin from "../../dist/index.js"
import { withHost } from "./host-entry-core.mjs"

export default withHost(plugin, {
  ceiling: 100_000,
  env: {
    DATABRICKS_SYNTHETIC_WORK_AUTH: "synthetic-work-access",
    DATABRICKS_SYNTHETIC_PERSONAL_AUTH: "synthetic-personal-access",
  },
})
