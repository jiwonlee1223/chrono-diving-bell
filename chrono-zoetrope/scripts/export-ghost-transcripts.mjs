// Firestore 'ghostTranscripts'에 쌓인 유령 대화를 transcripts/<pid>/<시작시각>_<1차|2차>.md·.txt로 내보낸다.
// 런타임 서버가 진행 중인 대화를 턴마다 같은 형식으로 저장하므로, 이 스크립트는 지난 대화를 채우는 용도다.
//   node scripts/export-ghost-transcripts.mjs              → 전체 참가자
//   node scripts/export-ghost-transcripts.mjs 김영규_850309 → 지정 참가자만(여러 명 가능)
//   --force                                               → 이미 있는 파일도 덮어쓴다
// 기본은 이미 있는 파일을 건너뛴다 — 손으로 다듬은 기록이 원본으로 되돌아가지 않게.
// 읽기만 한다 — Firestore는 건드리지 않는다.
import admin from 'firebase-admin'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  formatTranscriptMarkdown,
  formatTranscriptText,
  transcriptMarkdownPath
} from '../src/main/transcript-markdown.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'transcripts')
const sa = JSON.parse(fs.readFileSync(path.join(root, 'secrets', 'serviceAccountKey.json'), 'utf8'))
admin.initializeApp({ credential: admin.credential.cert(sa) })
const col = admin.firestore().collection('ghostTranscripts')

const force = process.argv.includes('--force')
const wanted = process.argv.slice(2).filter((a) => a !== '--force')
const docs = wanted.length
  ? (await Promise.all(wanted.map((id) => col.doc(id).get()))).filter((d) => d.exists)
  : (await col.get()).docs

let files = 0
let skipped = 0
for (const doc of docs) {
  const data = doc.data()
  const personaId = data.personaId || doc.id
  // 구버전 문서는 sessions 맵 없이 최상위 turns만 있다 — 세션 하나로 취급.
  const sessions = data.sessions || (data.turns ? { [`${data.flow || 'past'}-0`]: data } : {})
  for (const [key, s] of Object.entries(sessions)) {
    if (!s.turns?.length) continue
    const session = { name: data.name, personaId, sessionKey: key, turns: s.turns, ended: s.ended }
    for (const [ext, format] of [['.md', formatTranscriptMarkdown], ['.txt', formatTranscriptText]]) {
      const file = transcriptMarkdownPath(outDir, personaId, key, ext)
      if (!force && fs.existsSync(file)) {
        skipped++
        continue
      }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, format(session))
      files++
    }
  }
  console.log(`${personaId}: 세션 ${Object.keys(sessions).length}개`)
}
console.log(`완료 — 새로 쓴 파일 ${files}개, 이미 있어서 건너뜀 ${skipped}개 → ${outDir}`)
process.exit(0)
