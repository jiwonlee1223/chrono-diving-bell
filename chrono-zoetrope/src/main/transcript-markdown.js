// 유령 대화 기록(ghostTranscripts 세션 1개) → 마크다운. 런타임 서버(턴마다 자동 저장)와
// scripts/export-ghost-transcripts.mjs(Firestore 일괄 내보내기)가 같은 형식을 쓰도록 한 곳에 둔다.
// 형식: **사용자** : "…" / **에이전트** : "…" — 장면 전환은 한 줄 표시, 시스템 알림('상황')은 뺀다.
import path from 'node:path'

const kst = (ms) =>
  ms ? new Date(ms + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 19) : ''

// 세션 키 '<flow>-<시작ms>' — flow 'future'가 2차 체험(분기 미래), 'past'가 1차 체험.
export function parseSessionKey(sessionKey) {
  const [flow, ms] = String(sessionKey || '').split('-')
  return { flow: flow === 'future' ? 'future' : 'past', startedAt: Number(ms) || null }
}

export function transcriptMarkdownPath(baseDir, personaId, sessionKey, ext = '.md') {
  const { flow, startedAt } = parseSessionKey(sessionKey)
  const stamp = kst(startedAt || Date.now()).slice(0, 16).replace(' ', '_').replace(':', '-')
  return path.join(baseDir, personaId, `${stamp}_${flow === 'future' ? '2차' : '1차'}${ext}`)
}

// 같은 내용의 서식 없는 텍스트판(.txt) — 마크다운 기호 없이 [시각] 사용자 : "…" 한 줄씩.
export function formatTranscriptText({ name, personaId, sessionKey, turns = [], ended = false }) {
  const { flow, startedAt } = parseSessionKey(sessionKey)
  const out = [
    `${name || personaId} — ${flow === 'future' ? '2차 체험 (분기 미래)' : '1차 체험'} 대화`,
    `${personaId} · 세션 ${sessionKey} · 시작 ${kst(startedAt || turns[0]?.at)} · 마지막 ${kst(turns.at(-1)?.at)} (KST) · ${turns.length}턴 · ${ended ? '끝까지 진행' : '진행 중 또는 중단'}`,
    ''
  ]
  let chapter = null
  for (const t of turns) {
    if (t.chapter && t.chapter !== chapter) {
      chapter = t.chapter
      out.push(`[${chapter === 'future' ? '미래 장' : '과거 장'}]`, '')
    }
    const time = t.at ? `[${kst(t.at).slice(11)}] ` : ''
    if (t.who === '사람') out.push(`${time}사용자 : "${t.text}"`, '')
    else if (t.who === '유령') out.push(`${time}에이전트 : "${t.text}"`, '')
    else if (t.who === '장면') out.push(`(${String(t.text).split('—')[0].trim()} 장면이 화면에 떠오름)`, '')
  }
  return out.join('\n')
}

export function formatTranscriptMarkdown({ name, personaId, sessionKey, turns = [], ended = false }) {
  const { flow, startedAt } = parseSessionKey(sessionKey)
  const out = [
    `# ${name || personaId} — ${flow === 'future' ? '2차 체험 (분기 미래)' : '1차 체험'} 대화`,
    '',
    `> ${personaId} · 세션 ${sessionKey} · 시작 ${kst(startedAt || turns[0]?.at)} · 마지막 ${kst(turns.at(-1)?.at)} (KST) · ${turns.length}턴 · ${ended ? '끝까지 진행' : '진행 중 또는 중단'}`,
    ''
  ]
  let chapter = null
  for (const t of turns) {
    if (t.chapter && t.chapter !== chapter) {
      chapter = t.chapter
      out.push(`## ${chapter === 'future' ? '미래 장' : '과거 장'}`, '')
    }
    const time = t.at ? `<sub>${kst(t.at).slice(11)}</sub> ` : ''
    if (t.who === '사람') out.push(`${time}**사용자** : "${t.text}"`, '')
    else if (t.who === '유령') out.push(`${time}**에이전트** : "${t.text}"`, '')
    else if (t.who === '장면') out.push(`> 🎬 ${String(t.text).split('—')[0].trim()} 장면이 화면에 떠오름`, '')
  }
  return out.join('\n')
}
