import { describe, expect, it } from "vitest"
import { namesIn } from "../../scripts/brand-guard.mjs"

const banned = ["jel" + "ly", "to" + "qan", "ru" + "ne"]

describe("the brand guard", () => {
  it("finds each name, in any case and beside punctuation", () => {
    for (const name of banned) {
      expect(namesIn(`A sentence with ${name.toUpperCase()}, and (${name}).`)).toContain(name)
    }
  })

  it("leaves a longer word and an ordinary word alone", () => {
    expect(namesIn("prune runEvent jellyfish toqanic runes")).toEqual([])
  })
})
