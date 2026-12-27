import { describe, expect, it } from "vitest"
import { queryString, retryAfterSec } from "../../src/provider/http.js"

describe("the query-string serialiser", () => {
  it("sends a camelCase page cursor as the API's snake_case field", () => {
    expect(queryString({ job_id: 7, pageToken: "abc", max_results: 100 })).toBe("?job_id=7&page_token=abc&max_results=100")
  })

  it("passes existing snake_case keys through unchanged", () => {
    expect(queryString({ catalog_name: "main", schema_name: "default", entity_type: "TABLE" })).toBe("?catalog_name=main&schema_name=default&entity_type=TABLE")
  })

  it("repeats an array key and drops undefined and null", () => {
    expect(queryString({ ids: ["a", "b"], missing: undefined, empty: null })).toBe("?ids=a&ids=b")
  })
})

describe("Retry-After parsing", () => {
  const now = Date.UTC(2026, 11, 27, 12, 0, 0)

  it("parses non-negative integer delay-seconds and clamps oversized values safely", () => {
    expect(retryAfterSec("0", now)).toBe(0)
    expect(retryAfterSec("5", now)).toBe(5)
    expect(retryAfterSec(" 15 ", now)).toBe(15)
    expect(retryAfterSec("120", now)).toBe(120)
    expect(retryAfterSec("999999999999999999999", now)).toBe(Math.floor(Number.MAX_SAFE_INTEGER / 1000))
  })

  it("rejects empty, negative, fractional, non-decimal and invalid headers", () => {
    for (const value of [null, "", "   ", "-5", "1.5", "0x10", "1e2", "abc", "2026-12-27"]) {
      expect(retryAfterSec(value, now), JSON.stringify(value)).toBeUndefined()
    }
  })

  it("parses HTTP-dates strictly in UTC across RFC 9110 formats", () => {
    expect(retryAfterSec("Sun, 27 Dec 2026 12:00:45 GMT", now)).toBe(45)
    expect(retryAfterSec("Sun, 27 Dec 2026 11:59:00 GMT", now)).toBe(0)
    expect(retryAfterSec("Sunday, 27-Dec-26 12:00:30 GMT", now)).toBe(30)
    expect(retryAfterSec("Sun Dec 27 12:00:20 2026", now)).toBe(20)
    expect(retryAfterSec("Tue, 06 Jan 2026 12:00:00 GMT", Date.UTC(2026, 0, 6, 11, 59, 0))).toBe(60)
    expect(retryAfterSec("Tue Jan  6 12:00:00 2026", Date.UTC(2026, 0, 6, 11, 59, 0))).toBe(60)
  })

  it("rejects impossible calendar dates instead of rolling them over", () => {
    for (const value of [
      "Tue, 31 Feb 2026 00:00:00 GMT",
      "Fri, 31 Nov 2026 12:00:00 GMT",
      "Mon, 01 Jan 2026 25:00:00 GMT",
      "Mon, 01 Jan 2026 12:60:00 GMT",
      "Mon, 01 Jan 2026 12:00:60 GMT",
    ]) {
      expect(retryAfterSec(value, now), value).toBeUndefined()
    }
  })
})
