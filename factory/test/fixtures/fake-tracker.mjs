// In-memory Tracker with the same methods as makeGithub; every call is recorded in .calls as [method, ...args].
import { encodeState, decodeState } from '../../bin/state.mjs'
import { ownerCommands, TrackerError } from '../../bin/github.mjs'

export function makeFakeTracker(issues = [], { owner = 'me', bot = 'factory-bot' } = {}) {
  let nextId = 1000, nextPr = 100
  const byNum = new Map(issues.map(i => [i.number, { labels: [], body: '', createdAt: '2026-01-01', ...i, comments: [] }]))
  const prs = new Map()
  const failing = new Set()
  const broken = []   // [method, issue|undefined]: fails until fixed
  const calls = []
  const rec = (m, ...a) => {
    calls.push([m, ...a])
    if (failing.has(m)) { failing.delete(m); throw new TrackerError([m], 'API rate limit exceeded') }
    if (broken.some(([bm, bn]) => bm === m && (bn === undefined || bn === a[0]))) throw new TrackerError([m], 'API rate limit exceeded')
  }
  const t = {
    calls, prs, prDefaults: {},
    failNext: m => failing.add(m),
    breakIssue: (m, n) => broken.push([m, n]),
    issue: n => byNum.get(n),
    addComment(n, author, body, extra = {}) { const c = { id: nextId++, author, body, rocket: false, ...extra }; byNum.get(n).comments.push(c); return c.id },
    stateOf: n => { const c = byNum.get(n).comments.find(c => c.author === bot && c.body.includes('<!-- factory-state')); return c ? decodeState(c.body).state : null },
    botComments: n => byNum.get(n).comments.filter(c => c.author === bot && !c.body.includes('<!-- factory-state')).map(c => c.body),
    async findIssues(pick) { rec('findIssues', pick); return [...byNum.values()].map(({ comments, ...i }) => ({ ...i })) },
    async getIssue(n) { rec('getIssue', n); const i = byNum.get(n); return { ...i, comments: i.comments.map(c => ({ ...c })) } },
    async readState(n) {
      rec('readState', n)
      const issue = await t.getIssue(n)
      const c = issue.comments.find(c => c.body.includes('<!-- factory-state') && c.author === bot)
      if (!c) return { state: null, error: null, commentId: null, issue }
      return { ...decodeState(c.body), commentId: c.id, issue }
    },
    async writeState(n, state, commentId) {
      rec('writeState', n, structuredClone(state), commentId)
      const body = encodeState(state)
      const c = commentId && byNum.get(n).comments.find(c => c.id === commentId)
      if (c) { c.body = body; return c.id }
      return t.addComment(n, bot, body)
    },
    async comment(n, body) { rec('comment', n, body); t.addComment(n, bot, body) },
    async react(commentId) {
      rec('react', commentId)
      for (const i of byNum.values()) for (const c of i.comments) if (c.id === commentId) c.rocket = true
    },
    ownerCommands: issue => ownerCommands(issue, owner),
    async setLane(n, lane) { rec('setLane', n, lane) },
    async openPr(o) { rec('openPr', o); const n = nextPr++; prs.set(n, { state: 'OPEN', mergeable: true, checksGreen: true, ...t.prDefaults, ...o }); return n },
    async prForBranch(branch) { rec('prForBranch', branch); for (const [n, p] of prs) if (p.branch === branch && p.state === 'OPEN') return n; return null },
    async prStatus(pr) { rec('prStatus', pr); const p = prs.get(pr); return { state: p.state, mergeable: p.mergeable, checksGreen: p.checksGreen } },
    async mergePr(pr, method) { rec('mergePr', pr, method); prs.get(pr).state = 'MERGED' },
  }
  return t
}
