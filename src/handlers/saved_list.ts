/** `saved_list`: the `databricks.saved` snapshot's bind-time suggestion (contract §7 `scope.suggest`). */
import { sourceAccountOf } from "./sources/errors.js"
import { savedList } from "./sources/saved.js"
import type { Handler } from "./types.js"

const handler: Handler<"saved_list"> = async (input, call, deps) => {
  const account = sourceAccountOf(deps.options.accounts, input.account, deps.auth)
  return savedList(deps, { account }, call)
}

export default handler
