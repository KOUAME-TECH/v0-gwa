import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8")

describe("lot 090/091 — correctifs bloquants", () => {
  it("pay n'écrit jamais payment_status='processing' (refusé par orders_payment_status_check)", () => {
    const src = read("app/api/orders/[id]/pay/route.ts")
    expect(src).not.toMatch(/payment_status:\s*"processing"/)
  })

  it("POST /api/orders crée le séquestre avec le client admin et annule la commande en cas d'échec", () => {
    const src = read("app/api/orders/route.ts")
    expect(src).not.toMatch(/supabase\.from\("escrow_transactions"\)/)
    expect(src).toMatch(/const \{ error: escrowError \} = await admin\.from\("escrow_transactions"\)\.insert/)
    const block = src.slice(src.indexOf("if (escrowError)"), src.indexOf("if (escrowError)") + 500)
    expect(block).toMatch(/admin\.from\("orders"\)\.delete\(\)\.eq\("id", order\.id\)/)
    expect(block).toMatch(/releaseProduct/)
    expect(block).toMatch(/status: 500/)
  })
})
