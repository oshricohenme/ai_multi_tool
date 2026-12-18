// The tracker over the gh CLI. The engine's own calls use the bot's token (tracker.token_env); agents never get one.
import { spawn } from 'node:child_process'
import { encodeState, decodeState } from './state.mjs'

export class TrackerError extends Error {
  constructor(args, stderr) { super(`gh ${args.slice(0, 3).join(' ')} failed: ${String(stderr).trim()}`); this.name = 'TrackerError' }
}

export function ghExec(tokenEnv) {
  return (args, opts = {}) => new Promise(resolve => {
    const env = { ...process.env }
    if (tokenEnv && process.env[tokenEnv]) env.GH_TOKEN = process.env[tokenEnv]
    const child = spawn('gh', args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', e => resolve({ code: 127, stdout, stderr: e.message }))
    child.on('close', code => resolve({ code, stdout, stderr }))
    child.stdin.on('error', () => {})   // gh may exit before reading its input (EPIPE); its exit code tells the story
    child.stdin.end(opts.input ?? '')
  })
}

// Owner comments that start with '/' and carry no 🚀 yet, oldest first.
export function ownerCommands(issue, owner) {
  return (issue.comments || [])
    .filter(c => c.author === owner && !c.rocket && /^\/\w/.test(c.body.trim()))
    .map(c => {
      const body = c.body.trim()
      const sp = body.search(/\s/)
      return { commentId: c.id, name: sp < 0 ? body : body.slice(0, sp), text: sp < 0 ? '' : body.slice(sp).trim() }
    })
}

export function makeGithub({ repo, project, owner, bot, tokenEnv, exec = ghExec(tokenEnv) }) {
  // Only the bot's own state comment is trusted; without its login anyone could plant one.
  if (!bot) throw new Error('the tracker needs the bot login (tracker.bot, or gh api user for FACTORY_GH_TOKEN)')
  const run = async (args, opts) => {
    const r = await exec(args, opts)
    if (r.code !== 0) throw new TrackerError(args, r.stderr || r.stdout)
    return r.stdout
  }
  const json = async (args, opts) => JSON.parse((await run(args, opts)) || 'null')
  const issueFields = 'number,title,body,labels,createdAt'
  const flat = i => ({ number: i.number, title: i.title, body: i.body || '', labels: (i.labels || []).map(l => l.name ?? l), createdAt: i.createdAt })

  // Projects: "3" (owned by the repo's owner) or "someone/3".
  let proj = null
  const items = new Map()
  async function projectIds() {
    if (proj) return proj
    const [pOwner, num] = String(project).includes('/') ? String(project).split('/') : [repo.split('/')[0], String(project)]
    const id = (await run(['project', 'view', num, '--owner', pOwner, '--format', 'json', '--jq', '.id'])).trim()
    const { fields } = await json(['project', 'field-list', num, '--owner', pOwner, '--format', 'json'])
    const status = fields.find(f => f.name === 'Status')
    if (!status) throw new TrackerError(['project', 'field-list'], 'the project has no Status field')
    proj = { id, num, pOwner, fieldId: status.id, options: Object.fromEntries(status.options.map(o => [o.name, o.id])) }
    return proj
  }

  const t = {
    async findIssues(pick) {
      const list = await json(['issue', 'list', '-R', repo, '--search', pick, '--state', 'open', '--json', issueFields, '--limit', '200'])
      return list.map(flat)
    },
    async getIssue(n) {
      const [issue, pages] = await Promise.all([
        json(['issue', 'view', String(n), '-R', repo, '--json', issueFields]),
        json(['api', `repos/${repo}/issues/${n}/comments`, '--paginate', '--slurp']),
      ])
      const comments = pages.flat().map(c => ({ id: c.id, author: c.user?.login, body: c.body || '', rocket: (c.reactions?.rocket || 0) > 0 }))
      return { ...flat(issue), comments }
    },
    async readState(n) {
      const issue = await t.getIssue(n)
      // Only the bot's own comment counts, so nobody else can plant a state.
      const c = issue.comments.find(c => c.body.includes('<!-- factory-state') && c.author === bot)
      if (!c) return { state: null, error: null, commentId: null, issue }
      return { ...decodeState(c.body), commentId: c.id, issue }
    },
    async writeState(n, state, commentId) {
      const body = encodeState(state)
      if (commentId) {
        await run(['api', '-X', 'PATCH', `repos/${repo}/issues/comments/${commentId}`, '-f', `body=${body}`, '--jq', '.id'])
        return commentId
      }
      return Number((await run(['api', '-X', 'POST', `repos/${repo}/issues/${n}/comments`, '-f', `body=${body}`, '--jq', '.id'])).trim())
    },
    async comment(n, body) {
      await run(['api', '-X', 'POST', `repos/${repo}/issues/${n}/comments`, '-f', `body=<!-- bot -->\n${body}`, '--jq', '.id'])
    },
    async react(commentId, content = 'rocket') {
      await run(['api', '-X', 'POST', `repos/${repo}/issues/comments/${commentId}/reactions`, '-f', `content=${content}`, '--jq', '.id'])
    },
    ownerCommands: issue => ownerCommands(issue, owner),
    async setLane(n, lane) {
      if (!project || !lane) return
      const p = await projectIds()
      const option = p.options[lane]
      if (!option) throw new TrackerError(['project', 'item-edit'], `no Status option named '${lane}'`)
      if (!items.has(n)) {
        const item = await json(['project', 'item-add', p.num, '--owner', p.pOwner, '--url', `https://github.com/${repo}/issues/${n}`, '--format', 'json'])
        items.set(n, item.id)
      }
      await run(['project', 'item-edit', '--id', items.get(n), '--project-id', p.id, '--field-id', p.fieldId, '--single-select-option-id', option])
    },
    async openPr({ branch, base, title, body }) {
      const url = (await run(['pr', 'create', '-R', repo, '--head', branch, '--base', base, '--title', title, '--body', body])).trim()
      return Number(url.split('/').pop())
    },
    async prForBranch(branch) {
      // --head matches the branch name only, so a fork can offer a PR with the same name: keep ours.
      const list = await json(['pr', 'list', '-R', repo, '--head', branch, '--state', 'open', '--json', 'number,isCrossRepository'])
      return (list || []).find(p => !p.isCrossRepository)?.number ?? null
    },
    async prStatus(pr) {
      const v = await json(['pr', 'view', String(pr), '-R', repo, '--json', 'state,mergeable,statusCheckRollup'])
      const ok = ['SUCCESS', 'NEUTRAL', 'SKIPPED']
      const checksGreen = (v.statusCheckRollup || []).every(c => ok.includes(c.conclusion || c.state))
      // mergeable: null while GitHub is still computing it (UNKNOWN), so callers don't mistake it for a conflict.
      const mergeable = v.mergeable === 'MERGEABLE' ? true : v.mergeable === 'CONFLICTING' ? false : null
      return { state: v.state, mergeable, checksGreen }
    },
    async mergePr(pr, method = 'squash') {
      await run(['pr', 'merge', String(pr), '-R', repo, `--${method}`])
    },
  }
  return t
}
