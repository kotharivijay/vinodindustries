export const dynamic = 'force-dynamic'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { effectiveShade } from '@/lib/effective-shade'
import { buildLotInfoMap } from '@/lib/lot-info'

const db = prisma as any

export interface FinishedGoodsRow {
  felId: number
  finishEntryId: number
  finishSlipNo: number
  finishDate: string | null
  lotNo: string
  finishedThan: number
  /** still in the finish godown (not delivered / folded / re-pro'd) */
  availableThan: number
  /** already delivered to the party — pickable only as a customer return */
  deliveredThan: number
  challanNo: number | null
  challanDate: string | null
  party: string | null
  partyTag: string | null
  quality: string | null
  dyeSlipId: number | null
  dyeSlipNo: number | null
  dyeDate: string | null
  foldNo: number | null
  batchNo: number | null
  shade: string | null
  shadeDescription: string | null
  machine: string | null
}

// GET ?mode=godown|delivered&q=<party or lot text>
//
// Finished-goods lines (one per finish-program lot line) with the dye slip /
// fold batch / shade they came from. Feeds the "pick from finished goods"
// step when creating a RE-PRO lot.
//
//   mode=godown    (default) lines still in the finish godown
//   mode=delivered lines already delivered — for customer returns. Needs `q`
//                  (party name or lot text) so we never load the whole history.
//
// Per line, oldest finish first:
//   finished      = than (done) or doneThan (partial)
//   net           = finished − folding receipts on the line
//   out pool      = per lot, max(despatch register, delivery challans)
//                   + active RE-PRO sources, absorbed FIFO
//   availableThan = net − share of pool          (godown)
//   deliveredThan = share of pool                (customer return)
export async function GET(req: NextRequest) {
  const session = await getServerSession(authOptions)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const sp = req.nextUrl.searchParams
  const mode = sp.get('mode') === 'delivered' ? 'delivered' : 'godown'
  const q = (sp.get('q') || '').trim()
  if (mode === 'delivered' && q.length < 2) {
    return NextResponse.json({ rows: [], totalThan: 0, deliveredThan: 0, needsFilter: true })
  }

  const lk = (s: string) => s.toLowerCase().trim()
  const felStatus = { in: ['done', 'partial'] }
  const notRepro = { NOT: { lotNo: { startsWith: 'RE-PRO-', mode: 'insensitive' } } }

  // ── Phase 1: lot-level totals (small result sets) ──
  const [felByLot, receipts, despatched, dcLines, reproSources, parties, qLots] = await Promise.all([
    db.finishEntryLot.groupBy({ by: ['lotNo'], where: { status: felStatus, ...notRepro }, _sum: { than: true } }),
    db.foldingReceipt.findMany({ select: { lotEntryId: true, than: true, lotEntry: { select: { lotNo: true } } } }),
    db.despatchEntryLot.groupBy({ by: ['lotNo'], _sum: { than: true } }),
    db.finishDeliveryChallanLine.groupBy({ by: ['lotNo'], where: { challan: { status: { not: 'cancelled' } } }, _sum: { than: true } }),
    db.reProcessSource.findMany({ where: { reprocess: { status: { not: 'merged' } } }, select: { originalLotNo: true, than: true } }),
    db.party.findMany({ select: { name: true, tag: true } }),
    // Delivered mode: lots of parties whose name matches q (lot text is matched below)
    mode === 'delivered'
      ? db.greyEntry.findMany({ where: { party: { name: { contains: q, mode: 'insensitive' } } }, select: { lotNo: true }, distinct: ['lotNo'] })
      : Promise.resolve([]),
  ])
  const tagByParty = new Map<string, string | null>((parties as any[]).map(p => [p.name, p.tag ?? null]))

  const finishedByLot = new Map<string, number>()
  for (const r of felByLot as any[]) finishedByLot.set(lk(r.lotNo), (finishedByLot.get(lk(r.lotNo)) || 0) + (r._sum.than || 0))
  const receiptByFel = new Map<number, number>()
  const receiptByLot = new Map<string, number>()
  for (const r of receipts as any[]) {
    receiptByFel.set(r.lotEntryId, (receiptByFel.get(r.lotEntryId) || 0) + (r.than || 0))
    const k = lk(r.lotEntry?.lotNo || '')
    if (k) receiptByLot.set(k, (receiptByLot.get(k) || 0) + (r.than || 0))
  }
  const reg = new Map<string, number>(), dc = new Map<string, number>()
  for (const r of despatched as any[]) reg.set(lk(r.lotNo), (reg.get(lk(r.lotNo)) || 0) + (r._sum.than || 0))
  for (const r of dcLines as any[]) dc.set(lk(r.lotNo), (dc.get(lk(r.lotNo)) || 0) + (r._sum.than || 0))
  // Register (bill) and DC (challan) describe the same physical exit — take
  // the larger, not the sum.
  const outByLot = new Map<string, number>()
  for (const k of finishedByLot.keys()) outByLot.set(k, Math.max(reg.get(k) || 0, dc.get(k) || 0))
  const reproByLot = new Map<string, number>()
  for (const r of reproSources as any[]) reproByLot.set(lk(r.originalLotNo), (reproByLot.get(lk(r.originalLotNo)) || 0) + (r.than || 0))

  // ── Candidate lots ──
  const candidates: string[] = []
  const originalCase = new Map<string, string>()
  for (const r of felByLot as any[]) originalCase.set(lk(r.lotNo), r.lotNo)
  if (mode === 'godown') {
    for (const [k, fin] of finishedByLot) {
      const left = fin - (receiptByLot.get(k) || 0) - (outByLot.get(k) || 0) - (reproByLot.get(k) || 0)
      if (left > 0) candidates.push(originalCase.get(k)!)
    }
  } else {
    const partyLots = new Set((qLots as any[]).map(g => lk(g.lotNo)))
    const ql = q.toLowerCase()
    for (const k of finishedByLot.keys()) {
      if ((outByLot.get(k) || 0) <= 0) continue
      if (partyLots.has(k) || k.includes(ql)) candidates.push(originalCase.get(k)!)
    }
  }
  if (candidates.length === 0) return NextResponse.json({ rows: [], totalThan: 0, deliveredThan: 0 })

  // ── Phase 2: lines for candidate lots only ──
  const [fels, lotInfo] = await Promise.all([
    db.finishEntryLot.findMany({
      where: { status: felStatus, lotNo: { in: candidates, mode: 'insensitive' } },
      select: {
        id: true, lotNo: true, than: true, doneThan: true, status: true, dyeingEntryId: true,
        entry: { select: { id: true, slipNo: true, date: true } },
        finishDeliveryChallanLine: { select: { challan: { select: { challanNo: true, date: true, status: true } } } },
      },
      orderBy: [{ entry: { date: 'asc' } }, { id: 'asc' }],
    }) as Promise<any[]>,
    buildLotInfoMap(candidates),
  ])

  const pool = new Map<string, number>()
  for (const c of candidates) pool.set(lk(c), (outByLot.get(lk(c)) || 0) + (reproByLot.get(lk(c)) || 0))

  type Kept = { f: any; finished: number; avail: number; delivered: number }
  const kept: Kept[] = []
  for (const f of fels) {
    const key = lk(f.lotNo)
    const finished = f.status === 'done' ? f.than : f.doneThan
    const net = Math.max(0, finished - (receiptByFel.get(f.id) || 0))
    const p = pool.get(key) || 0
    const take = Math.min(net, p)
    pool.set(key, p - take)
    const avail = net - take
    if (mode === 'godown' ? avail <= 0 : take <= 0) continue
    kept.push({ f, finished, avail, delivered: take })
  }

  // Dye-slip details only for the lines we are returning
  const dyeIds = [...new Set(kept.map(k => k.f.dyeingEntryId).filter((x): x is number => x != null))]
  const dyes: any[] = dyeIds.length ? await db.dyeingEntry.findMany({
    where: { id: { in: dyeIds } },
    select: {
      id: true, slipNo: true, date: true, shadeName: true, shadeDescription: true,
      machine: { select: { name: true } },
      foldBatch: { select: { batchNo: true, shadeDescription: true, foldProgram: { select: { foldNo: true } }, shade: { select: { name: true, description: true } } } },
      additions: { select: { roundNo: true, resultShadeName: true, resultShadeDescription: true } },
    },
  }) : []
  const dyeById = new Map<number, any>(dyes.map(d => [d.id, d]))
  const iso = (x: any) => (x ? new Date(x).toISOString().slice(0, 10) : null)

  const rows: FinishedGoodsRow[] = kept.map(({ f, finished, avail, delivered }) => {
    const de = f.dyeingEntryId != null ? dyeById.get(f.dyeingEntryId) : null
    const eff = de ? effectiveShade({ shadeName: de.shadeName || de.foldBatch?.shade?.name || null, shadeDescription: de.shadeDescription ?? null, additions: de.additions }) : null
    const info = lotInfo.get(lk(f.lotNo))
    const ch = f.finishDeliveryChallanLine?.challan
    const chOk = ch && ch.status !== 'cancelled'
    return {
      felId: f.id,
      finishEntryId: f.entry.id,
      finishSlipNo: f.entry.slipNo,
      finishDate: iso(f.entry.date),
      lotNo: f.lotNo,
      finishedThan: finished,
      availableThan: avail,
      deliveredThan: delivered,
      challanNo: chOk ? ch.challanNo : null,
      challanDate: chOk ? iso(ch.date) : null,
      party: info?.party ?? null,
      partyTag: info?.party ? (tagByParty.get(info.party) ?? null) : null,
      quality: info?.quality ?? null,
      dyeSlipId: de?.id ?? null,
      dyeSlipNo: de?.slipNo ?? null,
      dyeDate: iso(de?.date),
      foldNo: de?.foldBatch?.foldProgram?.foldNo ?? null,
      batchNo: de?.foldBatch?.batchNo ?? null,
      shade: eff?.name ?? null,
      shadeDescription: eff ? (eff.changed ? eff.description : (de?.shadeDescription || de?.foldBatch?.shadeDescription || de?.foldBatch?.shade?.description || null)) : null,
      machine: de?.machine?.name ?? null,
    }
  })

  rows.sort((a, b) => b.finishSlipNo - a.finishSlipNo || a.lotNo.localeCompare(b.lotNo))
  return NextResponse.json({
    rows,
    totalThan: rows.reduce((s, r) => s + r.availableThan, 0),
    deliveredThan: rows.reduce((s, r) => s + r.deliveredThan, 0),
  })
}
