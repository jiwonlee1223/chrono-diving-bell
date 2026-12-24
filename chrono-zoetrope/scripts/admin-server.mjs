#!/usr/bin/env node
// 생애 라이브러리 검토(admin) 서버 — 의존성 제로 (node:http).
//
//   node scripts/admin-server.mjs [--port 8787] [--library <dir>] [--view-only]
//
// --view-only: 검토·모니터링 전용. 자동 생성과 고아 복구를 하지 않는다 —
//   생성은 별도 워커(npm run worker:listen)가 담당하는 운용에서 사용.
//   (view-only가 아닌 admin과 워커를 동시에 띄우면 서로의 generating을 리셋해
//   중복 생성이 날 수 있다 — 동시 운용은 반드시 view-only로.)
//
// 역할:
//   - admin/index.html 검토 UI 서빙
//   - 라이브러리 이미지·manifest 조회 API
//   - 문제 장 재생성 (현재 prompt-builder로 프롬프트를 재조립해 다시 생성)
//   - 장면 피드 제공 (/api/personas/{pid}/approved) — 노출 단(threads-prototype 등)이 소비.
//
// 검토 모델: 별도 승인 절차 없음 — 생성된 장은 전부 기본 노출이고,
// 문제가 있는 장만 어드민에서 재생성해 그 자리에서 교체한다.

import http from 'node:http'
import fs from 'node:fs/promises'
import { createReadStream, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ComfyUIClient } from '../src/main/comfyui/client.js'
import {
  GeminiClient,
  resolveGeminiApiKey,
  resolveGeminiConfig,
  nearestGeminiAspect,
  cropImageTo41
} from '../src/main/comfyui/gemini-client.js'
import {
  buildKontextWorkflow,
  buildSdxlWorkflow,
  randomSeed
} from '../src/main/comfyui/workflows.js'
import {
  initFirebase,
  listenProfiles,
  resetOrphanGenerating,
  resetOrphanLifeGraphGenerating,
  updateProfileFields,
  setLifeGraphSessionStatus,
  hideProfileRow,
  hideLifeGraphSessionRow,
  uploadPersonaVideos,
  uploadPersonaVideoClip,
  uploadPersonaFuneral,
  uploadPersonaGrave,
  downloadPhotos,
  uploadPersonaPanoramaImage,
  uploadPersonaReelPhotos,
  ensureLocalClipsFromFirebase,
  ensurePersonaMediaFromFirebase,
  fetchPersonaVideos,
  upsertPersonaManifest,
  fetchPersonaManifest,
  listAllPersonasFromFirebase,
  setRuntimeSession,
  fetchGhostTranscript,
  fetchExtrapolationRecord
} from '../src/main/comfyui/firestore-source.js'
// ComfyUI 서버 output에서 직접 회수하던 복구는 CLI 전용(scripts/recover-comfy-videos.mjs)으로 남기고,
// admin 버튼은 Firebase 정본 기준 '이어서 생성'(kind: 'resume')으로 대체했다.
import {
  processProfile,
  processLifeGraphSession,
  processBranchedFuture
} from '../src/main/comfyui/profile-worker.js'
import { composeScenePromptFor, personaId } from '../src/main/comfyui/prompt-builder.js'
import { uploadFutureLifeJourney } from '../src/main/comfyui/future-journey.js'
import {
  buildReelPhotoPlan,
  generateReelPhotos,
  normalizeReelVariant,
  reelVariantLabel,
  reelManifestKey,
  reelDirFor
} from '../src/main/comfyui/reel-photos.js'
import {
  synthesizeAgeScenes,
  synthesizeBranchedScenes,
  collectSessionPhotoURLs,
  collectStagePhotoURLs
} from '../src/main/comfyui/life-graph-plan.js'
import { prefixForEntry } from '../src/main/comfyui/face-anchor.js'
import { ensureEntryAgedAnchor } from '../src/main/comfyui/aged-anchor.js'
import { regenerateSeamfix } from '../src/main/comfyui/seamfix-legacy.js' // LEGACY: 기존 seamfix persona 재생성 전용
import {
  runFuneralWorkflow,
  normalizeVariant,
  funeralManifestKey,
  funeralVariantLabel
} from '../src/main/comfyui/funeral.js'
import {
  runGraveWorkflow,
  GRAVE_MANIFEST_KEY,
  graveManifestKey,
  graveVariantLabel
} from '../src/main/comfyui/grave.js'
import { readSession, writeSession, clearSession } from '../src/main/session-pointer.js'
import { VideoRegenerator } from '../src/main/comfyui/video-cache.js'
import { ReelBuilder } from '../src/main/comfyui/reel-builder.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const config = JSON.parse(
  await fs.readFile(path.join(root, 'src/main/config/comfyui.json'), 'utf-8')
)
config.gemini = resolveGeminiConfig(config.gemini, root) // apiKeyPath를 절대경로로
// 몽타주/릴/영상 재생성 설정 (릴 빌드가 쓴다).
const montage = JSON.parse(
  await fs.readFile(path.join(root, 'src/main/config/montage.json'), 'utf-8')
)
// Seedance(API 노드) 키 — seedance-flf 모드에서 클립 생성에 필요. 없으면 생성 시 에러로 안내.
const COMFY_API_KEY = montage.regen?.seedance?.apiKeyPath
  ? await fs
      .readFile(path.resolve(root, montage.regen.seedance.apiKeyPath), 'utf-8')
      .then((s) => s.trim())
      .catch(() => null)
  : null

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}
const PORT = parseInt(argOf('--port', '8787'), 10)
// 4창 런타임 서버(server/index.mjs) 주소 — "국면 바로가기" 바가 이리로 프록시된다.
const RUNTIME_URL = argOf('--runtime', 'http://localhost:8788')
const LIBRARY = path.resolve(root, argOf('--library', config.outDir))
const VIEW_ONLY = args.includes('--view-only')

// ── manifest 입출력 ────────────────────────────────────────────────
async function readManifest(pid) {
  const p = path.join(LIBRARY, pid, 'manifest.json')
  return JSON.parse(await fs.readFile(p, 'utf-8'))
}
// 별도 잡이 소유하는 공유 키 — 이 함수를 지나는 쓰기는 이 키들을 "보존"만 할 뿐 수정하지 않는
// 것이 기본이다(수정하는 호출자는 ownKeys로 소유를 선언). life-library FOREIGN_KEYS와 같은 원리.
const SHARED_MANIFEST_KEYS = [
  'funeral',
  'funeralFuture',
  'funeralBranched',
  'grave',
  'graveBranched',
  'reelPhotos',
  'reelPhotosFuture',
  'reelPhotosBranched',
  'lifeCuration',
  'clips'
]
async function writeManifest(pid, manifest, ownKeys = []) {
  // lost-update 방지(2026-08-17~18): 오래 달린 잡(재생성 등)이 시작 때 읽어둔 사본으로 전체를
  // 되쓰면, 그 사이 다른 잡이 기록한 것들이 읽던 시점의 값으로 회귀했다 — 분기 alt 장면 유실
  // (신용걸 alt-71/84/90), 분기 장례식·장지가 "생성됐다가 사라지는" 증상. 쓰기 직전 디스크
  // 판을 다시 읽어: images는 id 병합(디스크에만 있는 항목 보존), 공유 키는 소유자가 아니면
  // 디스크 판을 그대로 미러링한다(디스크에 없으면 stale 사본이 부활시키지 않게 지운다).
  try {
    const disk = JSON.parse(
      await fs.readFile(path.join(LIBRARY, pid, 'manifest.json'), 'utf-8')
    )
    if (Array.isArray(disk.images) && Array.isArray(manifest.images)) {
      const mem = new Map(manifest.images.map((i) => [i.id, i]))
      const diskIds = new Set(disk.images.map((i) => i.id))
      manifest.images = [
        ...disk.images.map((i) => mem.get(i.id) || i),
        ...manifest.images.filter((i) => !diskIds.has(i.id))
      ]
    }
    for (const k of SHARED_MANIFEST_KEYS) {
      if (ownKeys.includes(k)) continue
      if (k in disk) manifest[k] = disk[k]
      else delete manifest[k]
    }
    // profile lost-update 방지(2026-08-21): profile은 mirror가 아니라 병합으로 보호한다 —
    // 소유자(성별 수정·본인 사진 교체, ownKeys에 'profile')가 아니면 디스크 판이 통째로 이기고,
    // 소유자여도 디스크에만 있는 키(인생그래프 백업 등)는 보존해 얇은 사본이 상세를 지우지 못하게.
    if (disk.profile) {
      manifest.profile = ownKeys.includes('profile')
        ? { ...disk.profile, ...manifest.profile }
        : disk.profile
    }
  } catch {
    /* 디스크 판 없음/깨짐 — in-memory 그대로 */
  }
  await fs.writeFile(path.join(LIBRARY, pid, 'manifest.json'), JSON.stringify(manifest, null, 2))
  // Firebase 정본 동기화 — 생성/재생성/성별수정이 전부 이 함수를 지나므로 여기 한 곳이면 커버된다.
  // 실패해도 로컬 저장은 유지(정본 동기화는 best-effort). 다른 머신에서 hydrate로 복원된다.
  if (firebaseReady) {
    try {
      await upsertPersonaManifest(manifest)
    } catch (err) {
      logAction(`manifest 정본 동기화 실패 (${pid}): ${err.message}`)
    }
  }
}

// 오래 달린 잡(영상 clips·릴 등)이 시작 때 읽은 stale manifest로 전체 덮어쓰지 않게,
// 쓰기 직전 디스크 판을 다시 읽어 바꿀 키만 얹는다 — 그 사이 다른 잡이 더한 키(grave 등) 보존.
async function patchManifest(pid, patch) {
  const m = await readManifest(pid)
  Object.assign(m, patch)
  await writeManifest(pid, m, Object.keys(patch)) // patch한 키는 이 호출이 소유
  return m
}

// ── Firebase 정본 ↔ 로컬 캐시: 사용자 리스트 합집합 + 하이드레이션 ──────────
// 어드민을 이식 가능하게 만드는 핵심. 로컬 library 는 캐시일 뿐이고, 정본은 Firebase에 있다.
// 다른 머신에서 처음 열면 로컬이 비어 있어도 Firebase 명단이 뜨고, 필요 시 hydrate 로 복원한다.

const localPersonaExists = (pid) => existsSync(path.join(LIBRARY, pid, 'manifest.json'))

/** Firebase 전체 명단 + 내부 personaId 보강(정본 문서에 없던 profiles-only 항목은 이름/생년월일로 계산). */
async function firebasePersonaList() {
  const list = await listAllPersonasFromFirebase()
  for (const p of list) {
    if (!p.personaId && p.name && p.birthDate) {
      p.personaId = personaId({ name: p.name, birthDate: p.birthDate })
    }
  }
  return list
}

/**
 * Firebase 정본에서 로컬 library/{pid} 를 복원한다(manifest + 미디어).
 * @param {string} docKey  '이름_생년월일6자'
 * @returns {Promise<{ pid:string, images:number, reel:boolean, missing:string[] }>}
 */
async function hydratePersona(docKey) {
  if (!firebaseReady) throw new Error('Firebase 미연결')
  const manifest = await fetchPersonaManifest(docKey)
  if (!manifest) throw new Error(`Firebase에 manifest 정본이 없다: ${docKey}`)
  // 로컬 폴더명은 정본 문서 키(docKey)를 따른다 — manifest.personaId 필드는 p-해시로
  // 오염돼 있을 수 있어(과거 pid 미전달 버그) 그대로 쓰면 빈 껍데기 이중 폴더가 복원된다.
  const pid = docKey
  if (manifest.personaId !== docKey) manifest.personaId = docKey
  const dir = path.join(LIBRARY, pid)
  await fs.mkdir(dir, { recursive: true })
  await writeManifestLocalOnly(pid, manifest) // 정본에서 받은 걸 다시 정본에 쓰지 않게 로컬만 저장
  const media = await ensurePersonaMediaFromFirebase(manifest.profile, dir).catch((e) => {
    logAction(`hydrate 미디어 일부 실패 (${pid}): ${e.message}`)
    return { images: 0, reel: false, missing: [] }
  })
  return { pid, ...media }
}

/** writeManifest 의 로컬 전용판 — hydrate 는 이미 정본에서 받은 것이라 정본에 되쓰지 않는다. */
async function writeManifestLocalOnly(pid, manifest) {
  await fs.mkdir(path.join(LIBRARY, pid), { recursive: true })
  await fs.writeFile(path.join(LIBRARY, pid, 'manifest.json'), JSON.stringify(manifest, null, 2))
}

/**
 * pid 로 로컬 manifest 를 보장한다. 로컬에 있으면 그대로, 없으면 Firebase 명단에서 docKey 를 찾아 hydrate.
 * @returns {Promise<boolean>} true=로컬에 준비됨, false=Firebase에도 없음
 */
async function ensurePersonaLocal(pid) {
  if (localPersonaExists(pid)) return true
  if (!firebaseReady) return false
  const entry = (await firebasePersonaList()).find((p) => p.personaId === pid)
  if (!entry || !entry.hasManifest) return false
  await hydratePersona(entry.docKey)
  return localPersonaExists(pid)
}

// 이 persona(라이브러리 폴더 pid)가 지금 생성 중인가. 같은 머신이면 currentInfo로, view-only
// 뷰어면 생성 주체가 워커라 Firestore의 generating 문서로 판단한다(occupation·lifegraph 둘 다).
function isGeneratingPersona(pid) {
  if (currentInfo?.personaId === pid) return true
  return profiles.some((p) => {
    if (p.status === 'generating' && personaId(p) === pid) return true // occupation (폴더=personaId 해시)
    // lifegraph: 폴더명이 crafter id(p.id) 그대로 — 세션별 상태 중 하나라도 generating이면 생성 중.
    if (p.id === pid)
      return LIFE_GRAPH_SESSION_KEYS.some((k) => lifeGraphSessionStatus(p, k) === 'generating')
    return false
  })
}

// ── 재생성: 현재 prompt-builder 기준으로 프롬프트를 재조립해 다시 굴린다 ──
// (프롬프트 풀이 개편되면 재생성부터 바로 반영된다. 장면 문구(item.scene)는
//  플랜 시드에 고정된 재료라 그대로 쓴다. 구버전 manifest — 포트레이트 2단계 시절 —
//  의 장도 같은 규칙으로 원본 레퍼런스 기준 뒷모습 프롬프트로 재생성된다.)
// 생성 때 기록해둔 장면별 레퍼런스(referenceFile — 그 순간 실제 사진 또는 현재 얼굴 앵커)를 다시
// 읽어 재생성에 실는다. 파일이 없으면(구버전 manifest·다른 머신 hydrate로 _input 없음) null → 레퍼런스
// 없이 생성(프롬프트 접두어와 어긋나지만 안전한 폴백). face-anchor.js 규칙과 짝을 이룬다.
async function loadEntryReference(pid, entry, manifest = null) {
  if (entry.referenceFile) {
    try {
      return await fs.readFile(path.join(LIBRARY, pid, entry.referenceFile))
    } catch {
      /* 기록된 레퍼런스 유실(다른 머신 hydrate 등) → 아래 현재 얼굴 폴백 */
    }
  }
  // 얼굴 참조 최대화(2026-08-03): 기록된 레퍼런스를 못 읽어도 무참조로 굴리지 않는다 — 프롬프트가
  // "첨부 사진을 써라"인데 첨부가 없으면 모델이 얼굴을 발명한다(금발 외국인 실측). 원본 프로필
  // 얼굴 사진(manifest.referenceImage.local)이라도 실어 정체성을 잇는다.
  const localRef = manifest?.referenceImage?.local
  if (localRef) {
    try {
      const buf = await fs.readFile(localRef)
      logAction(
        `${pid}  [경고] 장면 ${entry.id} 레퍼런스 유실(${entry.referenceFile || '기록 없음'}) — 원본 얼굴 사진으로 폴백`
      )
      return buf
    } catch {
      /* 원본도 없음 */
    }
  }
  if (entry.referenceFile)
    logAction(`${pid}  [경고] 장면 ${entry.id} 레퍼런스 유실 — 얼굴 참조 없이 재생성(딴사람 위험)`)
  return null
}

// 거리감 재생성용 접미 프롬프트 — 목적은 단순히 카메라를 멀리 두는 게 아니라(2026-08-04 사용자
// 확정), **등장 인물 전원의 전신(머리끝~발끝)이 하나의 앵글 안에 잘리지 않고 들어오고, 발밑
// 바닥까지 전부 프레임에 담기게** 하는 것. 카메라 거리는 그걸 이루기 위한 수단으로만 지시한다.
// '거리감↑' 버튼을 눌렀을 때만 덧붙는다.
const DISTANCE_SUFFIX =
  ' ABSOLUTELY CRITICAL FRAMING — FULL BODIES, NOTHING CROPPED: EVERY person in the scene must be shown in' +
  ' COMPLETE FULL FIGURE from the top of their head to the soles of their feet, entirely inside the frame in one' +
  ' single angle. NO person may be cropped by any edge of the image — no cut-off heads, no cut-off legs, and' +
  ' above all their FEET and the floor they stand on MUST be visible. Move the camera back as far as needed to' +
  ' achieve this, with clear empty margin above every head and clearly visible floor below every pair of feet.' +
  ' The floor/ground must be rendered all the way down: a continuous stretch of visible floor fills the bottom of' +
  ' the panorama down to the nadir beneath the camera, including the patch of floor directly under each person,' +
  ' with their feet planted on it and their shadows falling on it. The ceiling/sky likewise remains unbroken' +
  ' across the top. If in doubt, make people SMALLER within the frame rather than ever cropping any part of them.'

async function regenerate(pid, id, opts = {}) {
  const manifest = await readManifest(pid)
  const entry = (manifest.images || []).find((img) => img.id === id)
  if (!entry) throw new Error(`항목 없음: ${id}`)

  // 재생성은 **생성과 동일하게 현재 config.workflow**를 쓴다(2026-07-22 — 예전엔 manifest.workflow를
  // 따라 구 persona가 seamfix 경로로 새서 생성/재생성 워크플로우·모델이 어긋났다). 이제 어느 persona든
  // 현행 워크플로우(equirect)·모델(flash)로 재생성돼 생성과 완전히 같다. manifest.workflow도 갱신해 정합.
  const wf = config.workflow
  manifest.workflow = wf
  // 2단계 aged 앵커 — aging 성인 장면(referenceKind 'anchor'/'aged')이면 그 나이의 얼굴 포트레이트를
  // 확보(없으면 pro로 1회 생성해 _aged/에 캐시)하고 entry를 'aged'로 업그레이드한다. 그러면 아래
  // prefixForEntry가 KEEP_FACE(얼굴 유지)를, regenerateGemini의 loadEntryReference가 그 포트레이트를
  // 싣는다 — 파노라마(flash)는 aging 없이 얼굴을 배치만 한다. 단일·전체 재생성 공통 진입점이라, 기존
  // persona도 전체 재생성 한 번으로 2단계 방식으로 옮겨진다(나이당 pro 1콜, 이후 캐시 재사용).
  if (wf === 'equirect' || wf === 'gemini') {
    try {
      const agedGclient = new GeminiClient({
        apiKey: await resolveGeminiApiKey(config.gemini),
        model: config.gemini?.model, // pro (gemini-3-pro-image) — 3:4 포트레이트라 4:1 제약 없음
        textModel: config.gemini?.textModel,
        timeoutMs: config.timeoutMs
      })
      // 캐시(_aged/{age}.png)도 기록된 앵커 파일도 없을 때 쓸 현재 얼굴 폴백 — hydrate 머신·'none' entry 커버.
      let fallbackFaceBuf = null
      if (manifest.referenceImage?.local) {
        try {
          fallbackFaceBuf = await fs.readFile(manifest.referenceImage.local)
        } catch {
          /* 원본 얼굴 없음 — 캐시 히트만 노린다 */
        }
      }
      const upgraded = await ensureEntryAgedAnchor({
        gclient: agedGclient,
        personaDir: path.join(LIBRARY, pid),
        entry,
        profile: manifest.profile,
        model: config.gemini?.model,
        // 현재 config 우선(2026-08-04) — 재생성은 워크플로우·프롬프트와 마찬가지로 항상 현행 설정을
        // 따른다. manifest 기록값은 config에 imageSize가 없을 때의 폴백일 뿐(구 persona 2K 고착 방지).
        imageSize: config.gemini?.imageSize || manifest.gemini?.imageSize,
        log: logAction,
        fallbackFaceBuf
      })
      if (upgraded) logAction(`${pid}  [얼굴] aged 앵커 적용  장면 ${entry.id} (${entry.age}세)`)
    } catch (e) {
      logAction(`aged 포트레이트 확보 실패(${entry.id}, 기존 방식으로 폴백): ${e.message}`)
    }
  }

  // 프롬프트도 항상 현재 prompt-builder 코드로 재조립한다(프롬프트 수정 시 기존 persona도 "재생성"
  // 한 번으로 반영). 장면 컨텍스트(entry.scene/age/isPast)와 레퍼런스(entry.referenceFile·referenceKind)는
  // entry에 남아 유지되므로 얼굴 앵커·나이 변환 접두어(prefixForEntry)도 함께 재적용된다.
  // (레퍼런스가 기록되지 않은 구버전 entry는 접두어·참조 없이 순수 장면 프롬프트로만 재조립된다.)
  entry.prompt = prefixForEntry(entry) + composeScenePromptFor(wf, manifest.profile, entry)
  // 거리감 재생성 — 이번 생성에만 거리 강조를 덧붙인다. 일반 재생성이 다시 돌면 프롬프트가
  // 재조립되므로 자동으로 원상 복구된다.
  if (opts.distance) entry.prompt += DISTANCE_SUFFIX

  const result = await runRegen(pid, manifest, entry, wf, opts)

  // 재생성된 이미지를 Firebase Storage 정본(generatedPanoramaImages)에 최신본으로 반영한다(best-effort,
  // 순차 await로 doc 경합 없음). manifest는 위 각 경로의 writeManifest가 이미 정본화했다. 이게 없으면
  // 다른 머신 hydrate가 옛 이미지를 받는다(로컬만 최신).
  if (firebaseReady && !entry.failed) {
    try {
      await uploadPersonaPanoramaImage({
        profile: manifest.profile,
        personaId: manifest.personaId,
        dir: path.join(LIBRARY, pid),
        image: entry
      })
    } catch (e) {
      logAction(`재생성 이미지 Firebase 반영 실패 (${entry.id}): ${e.message}`)
    }
  }
  return result
}

// 워크플로우별 재생성 디스패치 — regenerate()가 프롬프트 재조립 후 부르고, 반환 뒤 Firebase 반영을 얹는다.
async function runRegen(pid, manifest, entry, wf, opts = {}) {
  // equirect·gemini는 순수 Gemini 텍스트→이미지 — ComfyUI(kontext/sdxl)로 보내지 않는다(4:1 자동).
  if (wf === 'gemini' || wf === 'equirect') return regenerateGemini(pid, manifest, entry, opts)
  // LEGACY: 기존 seamfix persona 전용 — seamfix-legacy.js가 admin 내부 상태를 deps로 받아 처리한다.
  if (wf === 'seamfix')
    return regenerateSeamfix(pid, manifest, entry, {
      config,
      LIBRARY,
      writeManifest,
      loadEntryReference
    })

  const client = new ComfyUIClient({ host: config.host, timeoutMs: config.timeoutMs })
  try {
    const seed = randomSeed()
    let graph
    if (wf !== 'sdxl') {
      // kontext — 레퍼런스는 원본 프로필 사진 (뒷모습 구도라 포트레이트 단계가 없다)
      const buf = await fs.readFile(manifest.referenceImage.local)
      const uploaded = await client.uploadImage(buf, `${pid}-regen-ref.png`)
      graph = buildKontextWorkflow({
        prompt: entry.prompt,
        referenceImage: uploaded.name,
        width: manifest.image.width,
        height: manifest.image.height,
        seed,
        filenamePrefix: `chrono-zoetrope/${pid}/${path.basename(entry.file, '.png')}`
      })
    } else {
      graph = buildSdxlWorkflow({
        prompt: entry.prompt,
        width: manifest.image.width,
        height: manifest.image.height,
        seed,
        filenamePrefix: `chrono-zoetrope/${pid}/${path.basename(entry.file, '.png')}`
      })
    }

    const t0 = Date.now()
    const { promptId, images } = await client.generate(graph)
    await fs.writeFile(path.join(LIBRARY, pid, entry.file), images[0].data)

    entry.seed = seed
    entry.promptId = promptId
    entry.elapsedMs = Date.now() - t0
    entry.rev = (entry.rev || 0) + 1 // 클라이언트 캐시 버스팅용
    delete entry.failed // 재생성 성공 → failed 해제
    await writeManifest(pid, manifest)
    return { entry }
  } finally {
    client.close()
  }
}

// Gemini 백엔드 재생성 — 시드 개념이 없어 확률만 다시 굴린다.
// 생성 때 얼굴 앵커/실제 사진을 실었으면(entry.referenceFile) 재생성에도 같은 레퍼런스를 실어
// 프롬프트의 "첨부 사진을 써라" 지시와 어긋나지 않게 한다(없으면 텍스트→이미지).
async function regenerateGemini(pid, manifest, entry, opts = {}) {
  const gclient = new GeminiClient({
    apiKey: await resolveGeminiApiKey(config.gemini),
    model: manifest.gemini?.model || config.gemini?.model,
    textModel: config.gemini?.textModel,
    timeoutMs: config.timeoutMs
  })

  const refBuf = await loadEntryReference(pid, entry, manifest)
  const t0 = Date.now()
  let data = await gclient.generateImage({
    prompt: entry.prompt,
    references: refBuf ? [refBuf] : [],
    // pro는 4:1을 거부하므로 pro 경로는 지원 최대폭인 21:9로 생성 후 아래에서 4:1 중앙 크롭.
    aspectRatio: opts.pro
      ? '21:9'
      : nearestGeminiAspect(manifest.image.width, manifest.image.height),
    // 현재 config 우선(2026-08-04) — 구 persona manifest에 2K가 기록돼 있어도 재생성은 현행 4K로.
    imageSize: config.gemini?.imageSize || manifest.gemini?.imageSize || '2K',
    // flash(sceneModel) 고정 — pro는 4:1 파노라마를 거부한다. 생성(life-library)과 동일 모델.
    // 현재 config 우선 — config에서 sceneModel을 올리면 구 persona 재생성도 새 모델을 쓴다.
    // 단 opts.pro(카드의 'Pro 생성' 버튼)면 pro 모델(config.gemini.model)로 강제한다.
    model: opts.pro
      ? config.gemini?.model || manifest.gemini?.model
      : config.gemini?.sceneModel || manifest.gemini?.sceneModel || undefined
  })
  if (opts.pro) data = await cropImageTo41(data)
  await fs.writeFile(path.join(LIBRARY, pid, entry.file), data)

  entry.seed = null
  entry.promptId = null
  entry.elapsedMs = Date.now() - t0
  entry.rev = (entry.rev || 0) + 1 // 클라이언트 캐시 버스팅용
  delete entry.failed // 재생성 성공 → failed 해제
  await writeManifest(pid, manifest)
  return { entry }
}

// 전체 재생성 — 선택 persona의 전 장면을 순차로 regenerate(현재 프롬프트로 재조립)한다. HTTP 요청에
// 매달리지 않게 백그라운드로 돌리고, 진행은 /api/queue의 regenAll로 폴링한다. 중지는 regenAbort 플래그.
async function startRegenAll(pid) {
  if (regenJob) throw new Error('이미 전체 재생성이 진행 중입니다 — 끝난 뒤 다시 시도하세요')
  const manifest = await readManifest(pid)
  const ids = (manifest.images || []).map((im) => im.id)
  if (ids.length === 0) throw new Error('재생성할 장면이 없습니다')
  regenAbort = false
  regenJob = {
    pid,
    name: manifest.profile?.name || pid,
    done: 0,
    total: ids.length,
    startedAt: Date.now()
  }
  logAction(`[시작] 전체 재생성 시작: ${regenJob.name} (${ids.length}장)`)
  ;(async () => {
    let ok = 0
    let err = 0
    for (const id of ids) {
      if (regenAbort) break
      try {
        await regenerate(pid, id) // 프롬프트 재조립 + 참조 유지 + 이미지 재생성 + manifest 저장
        ok++
      } catch (e) {
        err++
        logAction(`  [실패] 전체 재생성 장면 실패 ${id}: ${e.message}`)
      }
      regenJob.done = ok + err
    }
    regenLast = {
      pid,
      name: regenJob.name,
      done: ok + err,
      total: ids.length,
      ok,
      err,
      cancelled: regenAbort,
      at: Date.now()
    }
    logAction(
      regenAbort
        ? `[중지] 전체 재생성 중지: ${regenJob.name} (${ok + err}/${ids.length})`
        : `[완료] 전체 재생성 완료: ${regenJob.name} (성공 ${ok}, 실패 ${err})`
    )
    regenJob = null
    regenAbort = false
  })()
}

// applySeamFix·regenerateSeamfix(seamfix 재생성)는 seamfix-legacy.js로 이동함(2026-07-22 격리).
// regenerate()가 wf==="seamfix"일 때 거기서 import한 regenerateSeamfix에 deps를 주입해 호출한다.

// ── 릴 사진(reel 전용 가로형, 필름스트립) 백필/재생성 대기열 ─────────────────────
// 새 제출은 워커(processProfile/processLifeGraphSession)가 파노라마 전에 자동 생성하지만,
// 그 이전에 만들어진 페르소나는 이 대기열로 사후 생성한다. 여러 명을 연달아 눌러도 순차 실행
// (동시 1잡 — 진행 표시·manifest 기록이 안 꼬인다). 한 잡 안에서는 generateReelPhotos가
// Gemini API를 concurrency장씩 병렬 호출해 1인당 소요를 줄인다.
// force=true면 그 판의 폴더·manifest 배열을 비우고 전부 새로(기본은 resume).
// 릴은 두 벌이다(variant): 'past'(3~현재, 1차 주마등) / 'future'(현재 다음 해~90세, 2차 미래 주마등).
// 큐는 (pid, variant) 쌍으로 구분한다 — 한 사람의 두 릴은 별개 작업이라 나란히 대기할 수 있다.
let reelPhotoQueue = [] // 대기열 [{ pid, variant, force }]
let reelPhotoJob = null // { pid, name, variant, done, total, startedAt }
let reelPhotoAbort = null // AbortController
let reelPhotoLast = null // { pid, name, variant, ok, err, cancelled?, error?, at }

// 대기열 등록 — 즉시 반환(유휴면 곧바로 시작). 같은 (pid, variant) 중복 등록은 거부.
function enqueueReelPhotos(pid, { force = false, variant = 'past' } = {}) {
  const v = normalizeReelVariant(variant)
  if (reelPhotoJob?.pid === pid && reelPhotoJob?.variant === v)
    throw new Error(`이 페르소나의 ${reelVariantLabel(v)} 사진을 이미 생성 중입니다`)
  if (reelPhotoQueue.some((q) => q.pid === pid && q.variant === v))
    throw new Error('이미 대기열에 있습니다')
  reelPhotoQueue.push({ pid, variant: v, force })
  pumpReelPhotos() // fire-and-forget — 에러는 pump 내부에서 reelPhotoLast로 기록
  return reelPhotoQueue.length // 등록 직후 대기 순번(0이면 바로 시작됨)
}

// 대기열 펌프 — 동시 1잡. reelPhotoJob을 **첫 await 전에 동기로** 세워 동시 클릭 경합을 차단한다.
// (이전 구현은 준비 단계(await)를 마친 뒤에야 잡을 세워, 거의 동시에 두 명을 누르면 둘 다 가드를
//  통과해 잡 상태·중지 컨트롤러가 서로 덮어써졌다 — "생성 중인데 표시가 사라지는" 증상의 원인.)
async function pumpReelPhotos() {
  if (reelPhotoJob || reelPhotoQueue.length === 0) return
  const { pid, force, variant } = reelPhotoQueue.shift()
  reelPhotoJob = {
    pid,
    name: pid, // 준비 후 실명으로 갱신
    variant,
    done: 0,
    total: config.reelPhotos?.count ?? 12,
    startedAt: Date.now()
  }
  reelPhotoAbort = new AbortController()
  try {
    await runReelPhotosJob(pid, { force, variant })
  } catch (e) {
    reelPhotoLast = {
      pid,
      name: reelPhotoJob?.name || pid,
      variant,
      error: e.message,
      at: Date.now()
    }
    logAction(`[실패] ${reelVariantLabel(variant)} 사진 생성 실패: ${e.message}`)
  } finally {
    reelPhotoJob = null
    reelPhotoAbort = null
    pumpReelPhotos() // 다음 대기 항목으로
  }
}

async function runReelPhotosJob(pid, { force = false, variant = 'past' } = {}) {
  const vkind = normalizeReelVariant(variant)
  const vlabel = reelVariantLabel(vkind)
  await ensurePersonaLocal(pid).catch(() => {})
  const manifest = await readManifest(pid)
  const profile = manifest.profile || {}
  if (!profile.birthDate)
    throw new Error('manifest.profile.birthDate가 없어 나이 배열을 만들 수 없습니다')
  const personaDir = path.join(LIBRARY, pid)

  if (force) {
    const mKey = reelManifestKey(vkind)
    await fs
      .rm(path.join(personaDir, reelDirFor(vkind)), { recursive: true, force: true })
      .catch(() => {})
    if (manifest[mKey]) {
      delete manifest[mKey]
      await writeManifest(pid, manifest, [mKey]) // force 삭제가 병합에 되살아나지 않게 소유 선언
    }
  }

  // 얼굴 앵커 — 생성 때 내려받은 로컬 캐시(_input) 첫 사진 → manifest에 기록된 경로 순으로 시도.
  // 하나도 없으면 텍스트-only로 생성한다(얼굴 정체성은 못 실음 — 로그로 알린다).
  const candidates = []
  try {
    const inputDir = path.join(personaDir, '_input')
    for (const f of (await fs.readdir(inputDir)).sort()) candidates.push(path.join(inputDir, f))
  } catch {
    /* _input 없음 */
  }
  if (manifest.referenceImage?.local) candidates.push(manifest.referenceImage.local)
  for (const ph of profile.photos || []) candidates.push(ph)
  let faceRef = null
  for (const c of candidates) {
    try {
      faceRef = { buffer: await fs.readFile(c), path: path.relative(personaDir, c) }
      break
    } catch {
      /* 다음 후보 */
    }
  }
  if (!faceRef) logAction(`[경고] 릴 사진: 얼굴 앵커 사진 없음 — 텍스트-only로 생성 (${pid})`)

  // life-graph(cdb-crafter) 페르소나면 가장 최근 제출 세션의 글로 나이별 장면을 재합성한다
  // (워커 자동 생성과 같은 재료). 실패·해당 없음이면 STAGES 폴백(§1 — 결정론 재료).
  let ageScenes = null
  const doc = profiles.find((p) => p.id === (profile.id || pid))
  if (doc) {
    const key = ['first', 'second', 'third']
      .filter((k) => doc[k])
      .sort(
        (a, b) => (toMillis(doc[`${b}SubmittedAt`]) || 0) - (toMillis(doc[`${a}SubmittedAt`]) || 0)
      )[0]
    if (key) {
      try {
        const synthClient = new GeminiClient({
          apiKey: await resolveGeminiApiKey(config.gemini),
          textModel: config.gemini?.textModel,
          timeoutMs: config.timeoutMs
        })
        if (vkind === 'branched') {
          // 3차 릴은 대화 기록 기반 분기 장면이 재료다 — 1·2차 합성 결과를 쓰면 분기가 아니게 된다.
          const transcript = await fetchGhostTranscript(doc)
          if (!transcript?.turns?.length)
            throw new Error('유령 대화 기록(ghostTranscripts) 없음 — 1·2차 체험 후 생성 가능')
          ageScenes = await synthesizeBranchedScenes(
            synthClient,
            doc,
            doc[key] || {},
            transcript.turns
          )
        } else {
          ageScenes = await synthesizeAgeScenes(synthClient, doc, doc[key] || {})
        }
      } catch (e) {
        logAction(`[경고] 릴 사진: 장면 합성 실패 — STAGES 폴백 (${e.message})`)
      }
    }
  }

  const plan = buildReelPhotoPlan(profile, {
    ...(config.reelPhotos || {}),
    variant: vkind,
    ageScenes
  })
  // 잡 자체는 pump가 이미 동기로 세워뒀다(경합 차단) — 여기서는 표시 정보만 채운다.
  if (reelPhotoJob) {
    reelPhotoJob.name = profile.name || pid
    reelPhotoJob.total = plan.length
  }
  if (plan.length === 0) {
    logAction(`[시작] ${vlabel} 사진: 만들 나이가 없습니다 — 건너뜀 (${profile.name || pid})`)
    reelPhotoLast = {
      pid,
      name: profile.name || pid,
      variant: vkind,
      ok: 0,
      err: 0,
      at: Date.now()
    }
    return
  }
  logAction(
    `[시작] ${vlabel} 사진 생성 시작: ${profile.name || pid} (${plan.length}장${force ? ', 전체 재생성' : ''})`
  )
  const gclient = new GeminiClient({
    apiKey: await resolveGeminiApiKey(config.gemini),
    model: config.gemini.model, // pro — 일반 비율 지원
    textModel: config.gemini.textModel,
    timeoutMs: config.timeoutMs
  })
  const r = await generateReelPhotos({
    plan,
    profile,
    personaDir,
    gclient,
    model: config.gemini.model,
    imageSize: config.gemini.imageSize,
    aspectRatio: config.reelPhotos?.aspectRatio, // 미지정이면 기본 4:3(가로형)
    concurrency: config.reelPhotos?.concurrency, // 잡 안 병렬 호출 수(미지정이면 기본 3)
    faceRef,
    retries: config.sceneRetries,
    variant: vkind,
    signal: reelPhotoAbort.signal,
    log: logAction,
    onManifest: async (m) => {
      if (reelPhotoJob) reelPhotoJob.done = (m[reelManifestKey(vkind)] || []).length
      if (firebaseReady) await upsertPersonaManifest(m)
    }
  })
  if (r.okCount && firebaseReady) {
    try {
      const up = await uploadPersonaReelPhotos({
        profile,
        personaId: pid,
        dir: personaDir,
        reelPhotos: r.reelPhotos,
        variant: vkind
      })
      logAction(`[Firebase] ${vlabel} 사진 ${up.count}장 업로드 (${profile.name || pid})`)
    } catch (e) {
      logAction(`[경고] ${vlabel} 사진 Firebase 업로드 실패(무시): ${e.message}`)
    }
  }
  reelPhotoLast = {
    pid,
    name: profile.name || pid,
    variant: vkind,
    ok: r.okCount,
    err: r.failedCount,
    cancelled: r.cancelled,
    at: Date.now()
  }
  logAction(
    r.cancelled
      ? `[중지] ${vlabel} 사진 생성 중지: ${reelPhotoLast.name} (${r.okCount}/${plan.length} — 재실행으로 이어짐)`
      : `[완료] ${vlabel} 사진 생성 완료: ${reelPhotoLast.name} (성공 ${r.okCount}, 실패 ${r.failedCount})`
  )
}

// ── 장례식(고인 시선 파노라마 + Wan 영상) 대기열 — 릴 사진 큐와 동일한 모델 ─────────
// 승인 게이트 워크플로우: ① stage 'image' — Gemini 파노라마 생성(워커 자동 or admin 버튼)
// → admin에 떠서 검토(review) → ② 연구자 승인(/funeral/approve) → ③ stage 'video' —
// admin 버튼으로만 Wan2.2 영상화 → ④ 완료 후 "Firebase 저장" 버튼(/funeral/upload).
// 각 생성은 manifest.funeral.history에 rev별로 남아 사용자별 과정을 트래킹한다.
// force=true(image)면 새 rev로 처음부터(재생성·승인 리셋), 기본은 진행 중이던 rev를 이어서.
// 장례식은 두 벌(variant)이다: 'present'(지금의 죽음) / 'future'(90세의 죽음). 큐·잡·결과는
// (pid, variant) 쌍으로 구분한다 — 같은 사람의 두 장례식은 서로 다른 작업이라 동시에 대기열에 설 수 있다.
let funeralQueue = [] // [{ pid, variant, force, stage }]
let funeralJob = null // { pid, name, variant, stage, phase: 'image'|'video', startedAt }
let funeralAbort = null // AbortController
let funeralLast = null // { pid, name, variant, ok, rev, stage, cancelled?, error?, at }

function enqueueFuneral(pid, { force = false, stage = 'image', variant = 'present', pro = false } = {}) {
  const v = normalizeVariant(variant)
  if (funeralJob?.pid === pid && funeralJob?.variant === v)
    throw new Error(`이 페르소나의 ${funeralVariantLabel(v)} 생성이 이미 진행 중입니다`)
  if (funeralQueue.some((q) => q.pid === pid && q.variant === v))
    throw new Error('이미 대기열에 있습니다')
  funeralQueue.push({ pid, variant: v, force, stage, pro })
  pumpFuneral() // fire-and-forget — 에러는 pump 내부에서 funeralLast로 기록
  return funeralQueue.length
}

// 동시 1잡 — reelPhoto 펌프와 같은 이유로 잡을 첫 await 전에 동기로 세운다(동시 클릭 경합 차단).
async function pumpFuneral() {
  if (funeralJob || funeralQueue.length === 0) return
  const { pid, force, stage, variant, pro } = funeralQueue.shift()
  funeralJob = { pid, name: pid, variant, stage, phase: stage, startedAt: Date.now() }
  funeralAbort = new AbortController()
  try {
    await runFuneralJob(pid, { force, stage, variant, pro })
  } catch (e) {
    funeralLast = {
      pid,
      name: funeralJob?.name || pid,
      ok: false,
      variant,
      stage,
      error: e.message,
      at: Date.now()
    }
    logAction(`[실패] ${funeralVariantLabel(variant)} 생성 실패: ${e.message}`)
  } finally {
    funeralJob = null
    funeralAbort = null
    pumpFuneral()
  }
}

async function runFuneralJob(
  pid,
  { force = false, stage = 'image', variant = 'present', pro = false } = {}
) {
  const vkind = normalizeVariant(variant)
  const vlabel = funeralVariantLabel(vkind)
  await ensurePersonaLocal(pid).catch(() => {})
  const manifest = await readManifest(pid)
  const profile = manifest.profile || {}
  const personaDir = path.join(LIBRARY, pid)
  if (funeralJob) funeralJob.name = profile.name || pid
  logAction(
    `[시작] ${vlabel} ${stage === 'video' ? '영상화' : `${pro ? 'Pro ' : ''}이미지 생성`} 시작: ${profile.name || pid}${force ? (stage === 'video' ? ' (영상만 재생성)' : ' (새 rev 재생성)') : ''}`
  )

  // 얼굴 앵커(영정의 주인 문맥용) — 릴 사진 잡과 같은 후보 순서로 시도, 없으면 텍스트-only.
  let faceRef = null
  const candidates = []
  try {
    const inputDir = path.join(personaDir, '_input')
    for (const f of (await fs.readdir(inputDir)).sort()) candidates.push(path.join(inputDir, f))
  } catch {
    /* _input 없음 */
  }
  if (manifest.referenceImage?.local) candidates.push(manifest.referenceImage.local)
  for (const c of candidates) {
    try {
      faceRef = await fs.readFile(c)
      break
    } catch {
      /* 다음 후보 */
    }
  }

  // 개인화 재료 — Firestore 구독 스냅샷에서 이 페르소나의 문서(본인 입력 세션 텍스트·occupation)를
  // 찾아 넘긴다. 없으면(구독 밖·미연결) 캐스트 합성 없이 범용 프롬프트로 생성된다.
  const doc = profiles.find((p) => p.id === (profile.id || pid)) || null

  // 로컬에 제출 사진이 없으면(다른 머신 hydrate — _input 없음) Firebase의 제출 사진을 내려받아
  // 얼굴 앵커로 쓴다. 영정 얼굴은 반드시 사용자 제출 사진이어야 하므로(2026-07-30 확정) 이 폴백이
  // 없으면 임의 얼굴로 생성된다. occupation 문서는 top-level photoURLs, 인생그래프 문서는 최근
  // 세션의 점에 붙은 사진(collectSessionPhotoURLs — 최신 과거부터)을 쓴다.
  //
  // 얼굴 앵커는 두 판(variant) 모두 "현재와 가장 가까운 제출 사진" 하나다. 미래 장례식(90세)의
  // 나이 변환은 여기서 다른 사진을 고르는 게 아니라 funeral.js의 ensureFuneralPortrait 안에서
  // aged-anchor(_aged/90.png)를 거쳐 이뤄진다 — 파노라마 파이프라인이 쓰는 것과 같은 캐시라
  // 90세 얼굴이 주마등 마지막 장면과 장례식 영정에서 일치한다.
  if (!faceRef && doc && firebaseReady) {
    try {
      let photoURLs = Array.isArray(doc.photoURLs) && doc.photoURLs.length ? doc.photoURLs : null
      if (!photoURLs) {
        // 최근 제출 세션 우선 — 릴 사진 잡과 같은 SubmittedAt 내림차순.
        const keys = ['first', 'second', 'third']
          .filter((k) => doc[k])
          .sort(
            (a, b) =>
              (toMillis(doc[`${b}SubmittedAt`]) || 0) - (toMillis(doc[`${a}SubmittedAt`]) || 0)
          )
        for (const k of keys) {
          const urls = collectSessionPhotoURLs(doc[k] || {}, doc)
          if (urls.length) {
            photoURLs = urls
            break
          }
        }
      }
      if (photoURLs?.length) {
        const paths = await downloadPhotos(
          { id: pid, photoURLs: [photoURLs[0]] },
          path.join(personaDir, '_input')
        )
        faceRef = await fs.readFile(paths[0])
        logAction(
          `  [다운로드] 얼굴 앵커: Firebase 제출 사진 다운로드 (${path.basename(paths[0])})`
        )
      }
    } catch (e) {
      logAction(`  [경고] 얼굴 앵커 Firebase 다운로드 실패: ${e.message}`)
    }
  }

  const gclient = new GeminiClient({
    apiKey: await resolveGeminiApiKey(config.gemini),
    model: config.gemini.model,
    textModel: config.gemini.textModel,
    timeoutMs: config.timeoutMs
  })
  // 분기 장례식이면 조문객 캐스트의 노년 근거인 분기 연대기를 Firebase 외삽 기록에서 되찾는다.
  let branchNarrative = null
  if (vkind === 'branched' && firebaseReady && profile) {
    try {
      branchNarrative = (await fetchExtrapolationRecord(profile, 'branched'))?.narrative || null
      if (branchNarrative) logAction('  [Firebase] 분기 연대기 로드 — 조문객 캐스트에 반영')
    } catch (e) {
      logAction(`  [경고] 분기 연대기 로드 실패(종전 재료로 진행): ${e.message}`)
    }
  }
  const r = await runFuneralWorkflow({
    personaDir,
    gclient,
    config,
    stage,
    variant: vkind,
    doc,
    branchNarrative,
    faceRef,
    force,
    pro,
    signal: funeralAbort.signal,
    log: logAction,
    onManifest: async (m) => {
      if (firebaseReady) await upsertPersonaManifest(m).catch(() => {})
    },
    onProgress: (e) => {
      if (funeralJob) funeralJob.phase = e.phase
    }
  })
  funeralLast = {
    pid,
    name: profile.name || pid,
    ok: r.ok,
    rev: r.rev,
    variant: vkind,
    stage,
    cancelled: r.cancelled,
    error: r.error || null,
    at: Date.now()
  }
  const what = stage === 'video' ? '영상화' : '이미지 생성'
  logAction(
    r.cancelled
      ? `[중지] ${vlabel} ${what} 중지: ${funeralLast.name} (rev ${r.rev} — 재실행으로 이어짐)`
      : r.ok
        ? `[완료] ${vlabel} ${what} 완료: ${funeralLast.name} (rev ${r.rev})${stage === 'image' ? ' — 검토·승인 대기' : ' — Firebase 저장 가능'}`
        : `[실패] ${vlabel} ${what} 실패: ${funeralLast.name} — ${r.error}`
  )
}

// ── 장지(안식처) 파노라마 큐 — 장례식 큐와 같은 구조, variant 없음(1차 전용) ──────────
// 장례식과 별개의 생성물: 묻히길 바란 곳(burialSite)의 풍경 + 묘비석. funeral 큐를 그대로
// 축소한 형태(동시 1잡, 승인 게이트, image/video 2단계). 얼굴 앵커는 불필요(무인 풍경).
let graveQueue = [] // [{ pid, force, stage }]
let graveJob = null // { pid, name, stage, phase, startedAt }
let graveAbort = null
let graveLast = null // { pid, name, ok, rev, stage, cancelled?, error?, at }

// variant: 'present'(1차 장지) | 'branched'(2차 체험 — 분기된 삶의 안식처, 1·2·3차 소스 분리 원칙).
function enqueueGrave(pid, { force = false, stage = 'image', variant = 'present' } = {}) {
  const v = variant === 'branched' ? 'branched' : 'present'
  if (graveJob?.pid === pid && (graveJob.variant || 'present') === v)
    throw new Error(`이 페르소나의 ${graveVariantLabel(v)} 생성이 이미 진행 중입니다`)
  if (graveQueue.some((q) => q.pid === pid && (q.variant || 'present') === v))
    throw new Error('이미 대기열에 있습니다')
  graveQueue.push({ pid, force, stage, variant: v })
  pumpGrave()
  return graveQueue.length
}

async function pumpGrave() {
  if (graveJob || graveQueue.length === 0) return
  const { pid, force, stage, variant } = graveQueue.shift()
  graveJob = { pid, name: pid, stage, phase: stage, variant, startedAt: Date.now() }
  graveAbort = new AbortController()
  try {
    await runGraveJob(pid, { force, stage, variant })
  } catch (e) {
    graveLast = {
      pid,
      name: graveJob?.name || pid,
      ok: false,
      stage,
      variant,
      error: e.message,
      at: Date.now()
    }
    logAction(`[실패] ${graveVariantLabel(variant)} 생성 실패: ${e.message}`)
  } finally {
    graveJob = null
    graveAbort = null
    pumpGrave()
  }
}

async function runGraveJob(pid, { force = false, stage = 'image', variant = 'present' } = {}) {
  const vlabel = graveVariantLabel(variant)
  await ensurePersonaLocal(pid).catch(() => {})
  const manifest = await readManifest(pid)
  const profile = manifest.profile || {}
  const personaDir = path.join(LIBRARY, pid)
  if (graveJob) graveJob.name = profile.name || pid
  logAction(
    `[시작] ${vlabel} ${stage === 'video' ? '영상화' : '이미지 생성'} 시작: ${profile.name || pid}${force ? (stage === 'video' ? ' (영상만 재생성)' : ' (새 rev 재생성)') : ''}`
  )
  const doc = profiles.find((p) => p.id === (profile.id || pid)) || null
  // 분기 장지: 안식처의 근거인 분기 연대기를 Firebase 외삽 기록에서 되찾는다(장례식과 동일).
  let branchNarrative = null
  if (variant === 'branched' && firebaseReady && profile) {
    try {
      branchNarrative = (await fetchExtrapolationRecord(profile, 'branched'))?.narrative || null
      if (branchNarrative) logAction('  [Firebase] 분기 연대기 로드 — 장지 배경에 반영')
    } catch (e) {
      logAction(`  [경고] 분기 연대기 로드 실패(종전 재료로 진행): ${e.message}`)
    }
  }
  const gclient = new GeminiClient({
    apiKey: await resolveGeminiApiKey(config.gemini),
    model: config.gemini.model,
    textModel: config.gemini.textModel,
    timeoutMs: config.timeoutMs
  })
  const r = await runGraveWorkflow({
    personaDir,
    gclient,
    config,
    stage,
    variant,
    branchNarrative,
    doc,
    force,
    signal: graveAbort.signal,
    log: logAction,
    onManifest: async (m) => {
      if (firebaseReady) await upsertPersonaManifest(m).catch(() => {})
    },
    onProgress: (e) => {
      if (graveJob) graveJob.phase = e.phase
    }
  })
  graveLast = {
    pid,
    name: profile.name || pid,
    ok: r.ok,
    rev: r.rev,
    stage,
    variant,
    cancelled: r.cancelled,
    error: r.error || null,
    at: Date.now()
  }
  const what = stage === 'video' ? '영상화' : '이미지 생성'
  logAction(
    r.cancelled
      ? `[중지] ${vlabel} ${what} 중지: ${graveLast.name} (rev ${r.rev} — 재실행으로 이어짐)`
      : r.ok
        ? `[완료] ${vlabel} ${what} 완료: ${graveLast.name} (rev ${r.rev})${stage === 'image' ? ' — 검토·승인 대기' : ' — Firebase 저장 가능'}`
        : `[실패] ${vlabel} ${what} 실패: ${graveLast.name} — ${r.error}`
  )
}

// ── HTTP 서버 ─────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.json': 'application/json',
  '.mp4': 'video/mp4'
}

function send(res, status, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body
  res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' })
  res.end(data)
}

// 영상 스트리밍 (Range 지원 — <video> 시킹). reel.mp4·videos/<id>.mp4 서빙에 쓴다.
async function serveFile(req, res, absPath, mime) {
  let stat
  try {
    stat = await fs.stat(absPath)
  } catch {
    return send(res, 404, { error: 'not found' })
  }
  const range = req.headers.range
  const base = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*'
  }
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range)
    const start = m && m[1] ? parseInt(m[1], 10) : 0
    const end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
      return res.end()
    }
    res.writeHead(206, {
      ...base,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1
    })
    return createReadStream(absPath, { start, end }).pipe(res)
  }
  res.writeHead(200, { ...base, 'Content-Length': stat.size })
  createReadStream(absPath).pipe(res)
}
async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')
}

// 액션 로그 — 어떤 장을 언제 재생성했는지 터미널에 남긴다.
const HHMMSS = () => new Date().toTimeString().slice(0, 8)
function logAction(text) {
  console.log(`[${HHMMSS()}] ${text}`)
}

// ── 자동 생성 컨트롤러 (Firestore 큐 → 직렬 생성, 동시 1개) ─────────────
// collector 제출 큐를 구독하고, 유휴 상태면 가장 오래된 submitted를 자동 생성한다.
// 프로세스가 하나뿐이라 '동시 1개'는 current 플래그로 자연히 보장된다.
// generate-from-firestore.mjs 워커와 동일한 processProfile을 공유한다.
const saPath = config.firebase?.serviceAccountPath
  ? path.resolve(root, config.firebase.serviceAccountPath)
  : undefined

let firebaseReady = false
let profiles = [] // 최신 Firestore 스냅샷 (createdAt asc)
let autoOn = !VIEW_ONLY // 일시정지 토글 (view-only면 영구 OFF — /api/autogen에서도 켤 수 없다)
let current = null // 생성 중인 pid — 동시 1개 보장
let currentInfo = null // { pid, name, done, total, startedAt }
let lastResult = null // { pid, ok, error, at }
let currentAbort = null // 진행 중 이미지 생성 취소용 AbortController (일시정지·중지 버튼)
let currentCancelKind = 'pause' // 'pause'|'stop' — 진행 중 취소 요청의 종류(일시정지 vs 중지)
const stoppedIds = new Set() // '중지'로 세워둔 항목 id(pid 또는 pid#key) — 자동생성이 건너뛴다(재개로 해제)

const toMillis = (ts) => (ts && typeof ts.toMillis === 'function' ? ts.toMillis() : null)

// ── 주마등 영상 큐 (2단계: 클립 생성 → 릴 합성) — 이미지 큐(Gemini)와 독립·병렬 ──────
// 자동 트리거 없음. 연구자가 admin에서 버튼으로 단계별 실행한다:
//   kind='clips': 전 장면을 Wan 클립(videos/<id>.mp4)으로 생성 (오래 걸림, 일시정지/중단 가능).
//   kind='reel' : 사전 생성된 클립들을 크로스페이드로 90초 릴(reel.mp4)로 합성 (ffmpeg, 빠름).
// 클립은 4창 런타임 FREEZE가 그대로 재생하는 사전 생성물이다(전시 중 생성 없음).
let videoQueue = [] //      [{ pid, kind }]
let videoBuilding = null // 현재 빌드 중 { pid, kind } | null
let videoJob = null //      { pid, kind, phase, done, total, durationSec } 진행 상태
let videoLast = null //     { pid, kind, ok, cancelled, pauseKind, error, at }

// 전체 재생성 — 선택 persona의 전 장면을 순차로 재생성(현재 프롬프트로 재조립)하는 백그라운드 잡.
let regenJob = null //   { pid, name, done, total, startedAt } | null
let regenAbort = false // 진행 중 전체 재생성 중지 요청
let regenLast = null //  { pid, done, total, ok, err, cancelled, at }
let videoCancel = false //  현재 작업 중단 요청 (클립 사이에서 확인)
let videoCancelKind = 'stop' // 'pause' | 'stop' — 사용자에게 보여줄 라벨용

function enqueueVideo(pid, kind, extra = {}) {
  if (!pid) return
  // 단건(kind='clip')은 sceneId까지 같아야 중복 — 다른 장면끼리는 나란히 대기 가능.
  const same = (v) => v && v.pid === pid && v.kind === kind && v.sceneId === extra.sceneId
  const dup = videoQueue.some(same) || same(videoBuilding)
  if (dup) return
  videoQueue.push({ pid, kind, ...extra })
  logAction(
    `영상 대기열 추가: ${kind}${extra.sceneId ? ` ${extra.sceneId}` : ''} ${pid} (대기 ${videoQueue.length})`
  )
  pumpVideo()
}

async function pumpVideo() {
  if (videoBuilding || videoQueue.length === 0) return
  const job = (videoBuilding = videoQueue.shift())
  const { pid, kind } = job
  videoCancel = false
  videoJob = { pid, kind, phase: 'start', done: 0, total: 0 }
  let regenerator = null
  try {
    const mode = montage.regen.mode // 'seedance' | 'wan' | 'mock'
    const sd = mode === 'seedance'
    if (sd && !COMFY_API_KEY)
      throw new Error(
        'Seedance API 키 없음 — secrets/comfy-api-key.txt 필요 (또는 regen.mode를 wan으로)'
      )

    const manifest = await readManifest(pid)
    const personaDir = path.join(LIBRARY, pid)
    // scene 순서(출생→죽음). 루프 프롬프트에 age가 필요하므로 함께 싣는다.
    const scenes = (manifest.images || [])
      .filter((im) => !im.failed && !im.excluded) // excluded: admin에서 영상화 제외한 장면
      .map((im) => ({
        id: im.id,
        absPath: path.join(personaDir, im.file),
        scene: im.scene,
        age: im.age,
        branch: im.branch // 분기(3차) 장면은 wan.videoBranch 규격으로 생성된다
      }))
    regenerator = new VideoRegenerator({
      host: config.host,
      regen: montage.regen,
      personaDir,
      apiKey: COMFY_API_KEY
    })
    const builder = new ReelBuilder({ regenerator, reel: montage.reel, log: logAction })

    if (kind === 'clips') {
      // 영상 생성(둘 다 장면당 1개): seedance → 10초 루프 | wan → Wan I2V
      const total = scenes.length
      videoJob = { pid, kind, phase: 'clip', done: 0, total }
      logAction(`[시작] 영상 생성 시작 [${mode}]: ${manifest.profile?.name || pid} (${total}장)`)
      const clips = await builder.ensureClips(scenes, {
        onProgress: (e) => (videoJob = { pid, kind, ...e }),
        shouldCancel: () => videoCancel
      })
      const done = clips.filter(Boolean).length
      await patchManifest(pid, { clips: { mode, done, total, builtAt: new Date().toISOString() } })
      videoLast = { pid, kind, ok: true, at: Date.now() }
      logAction(`[완료] 영상 생성 완료: ${pid} — ${done}/${total}`)
      // Firebase 'generatedVideos' 컬렉션에 클립 업로드 (이미지와 동일 형식). 실패해도 잡은 성공 유지.
      if (firebaseReady && config.firebase?.uploadGenerated !== false) {
        try {
          const up = await uploadPersonaVideos({
            profile: manifest.profile,
            personaId: pid,
            dir: personaDir,
            images: manifest.images,
            kind: 'clips'
          })
          logAction(`  ↑ Firebase 영상 업로드: ${up.count}개 → 'generatedVideos'/${up.key}`)
        } catch (e) {
          logAction(`  [경고] Firebase 영상 업로드 실패(로컬 보존됨): ${e.message}`)
          videoLast = { ...(videoLast || {}), firebaseWarn: `클립 업로드 실패: ${e.message}` }
        }
      }
    } else if (kind === 'clip') {
      // 단건 재생성: 장면 1개만 강제로 새로 만들어 로컬 videos/<id>.mp4와 Firebase 정본을
      // 같은 경로에 덮어쓴다 — 이전 판은 어디에도 남지 않는다. 릴은 파생물이라 낡은 상태가 된다.
      const scene = scenes.find((s) => s.id === job.sceneId)
      if (!scene) throw new Error(`장면 없음(실패·영상 제외 장면 불가): ${job.sceneId}`)
      videoJob = { pid, kind, phase: 'clip', done: 0, total: 1, id: scene.id }
      logAction(
        `[시작] 영상 단건 재생성 [${mode}]: ${manifest.profile?.name || pid} — 장면 ${scene.id}`
      )
      const out = await regenerator.regenerate(scene, {
        force: true,
        onProgress: (e) => (videoJob = { pid, kind, id: scene.id, ...e })
      })
      if (!out) throw new Error('영상 생성 결과 없음 (mock 모드거나 백엔드 실패)')
      videoLast = { pid, kind, id: scene.id, ok: true, at: Date.now() }
      logAction(`[완료] 영상 단건 재생성 완료: ${pid} — ${scene.id} (릴에 반영하려면 릴 재생성)`)
      if (firebaseReady && config.firebase?.uploadGenerated !== false) {
        try {
          const im = (manifest.images || []).find((x) => x.id === scene.id) || {}
          const up = await uploadPersonaVideoClip({
            profile: manifest.profile,
            personaId: pid,
            dir: personaDir,
            image: { id: scene.id, age: im.age, year: im.year, scene: im.scene, isPast: im.isPast }
          })
          logAction(`  ↑ Firebase 클립 덮어쓰기: ${scene.id} → 'generatedVideos'/${up.key}`)
        } catch (e) {
          logAction(`  [경고] Firebase 클립 업로드 실패(로컬 보존됨): ${e.message}`)
          videoLast = { ...(videoLast || {}), firebaseWarn: `클립 업로드 실패: ${e.message}` }
        }
      }
    } else if (kind === 'resume') {
      // 이어서 생성: 생성 중 ComfyUI 큐가 끊겨 일부만 만들어진 경우. manifest.clips.done 이 어긋나
      // 0/30 으로 보여도, Firebase 정본에 이미 저장된 클립을 로컬 캐시로 내려받아 그만큼 건너뛰고,
      // 부족한 장면만 새로 생성한 뒤 다시 업로드한다. (진행 상황의 정본은 Firebase 클립 문서다.)
      const total = scenes.length
      videoJob = { pid, kind, phase: 'fetch', done: 0, total }
      logAction(`[시작] 이어서 생성 시작 [${mode}]: ${manifest.profile?.name || pid} (${total}장)`)
      // 1) Firebase 정본에서 이미 생성된 클립을 로컬 캐시(videos/<id>.mp4)로 하이드레이트.
      //    없는 장면은 missing 으로 남고, 아래 ensureClips 가 그 장면만 생성한다.
      let fetched = 0
      if (firebaseReady) {
        try {
          const { paths } = await ensureLocalClipsFromFirebase(manifest.profile, personaDir, {
            ids: scenes.map((s) => s.id),
            onProgress: (e) => (videoJob = { pid, kind, ...e })
          })
          fetched = paths.size
          logAction(`  ↓ Firebase에서 회수: ${fetched}/${total}장 (나머지만 생성)`)
        } catch (e) {
          logAction(`  [경고] Firebase 클립 조회 실패(로컬 캐시만으로 이어감): ${e.message}`)
        }
      }
      // 2) 캐시 적중은 건너뛰고 부족한 장면만 생성.
      const clips = await builder.ensureClips(scenes, {
        onProgress: (e) => (videoJob = { pid, kind, ...e }),
        shouldCancel: () => videoCancel
      })
      const done = clips.filter(Boolean).length
      await patchManifest(pid, {
        clips: {
          mode,
          done,
          total,
          builtAt: new Date().toISOString(),
          resumedAt: new Date().toISOString()
        }
      })
      videoLast = { pid, kind, ok: true, at: Date.now() }
      logAction(
        `[완료] 이어서 생성 완료: ${pid} — ${done}/${total} (Firebase 회수 ${fetched} + 신규 ${done - fetched})`
      )
      if (firebaseReady && config.firebase?.uploadGenerated !== false && done > 0) {
        try {
          const up = await uploadPersonaVideos({
            profile: manifest.profile,
            personaId: pid,
            dir: personaDir,
            images: manifest.images,
            kind: 'clips'
          })
          logAction(`  ↑ Firebase 영상 업로드: ${up.count}개 → 'generatedVideos'/${up.key}`)
        } catch (e) {
          logAction(`  [경고] Firebase 영상 업로드 실패(로컬 보존됨): ${e.message}`)
          videoLast = { ...(videoLast || {}), firebaseWarn: `클립 업로드 실패: ${e.message}` }
        }
      }
    } else {
      // 릴 합성: seedance → 루프 이어붙여 fast-forward | wan → 크로스페이드
      // 릴 범위 = 탄생~현재 나이 장면만(montage.reel.birthToCurrentOnly, 기본 true). 미래(현재 나이 이후)
      // 장면 영상은 릴에서 빼고, 부끄부끄(유령) 인터랙션에서 찾아보게 남긴다. 클립 자체는 전부 생성돼 있다.
      let reelScenes = scenes
      if (montage.reel?.birthToCurrentOnly !== false) {
        const birthYear = parseInt(String(manifest.profile?.birthDate || '').slice(0, 4), 10)
        const currentYear = new Date().getFullYear()
        if (Number.isFinite(birthYear)) {
          reelScenes = scenes.filter((s) => birthYear + (s.age ?? 0) <= currentYear)
          logAction(
            `  릴 범위: 탄생~현재(${currentYear - birthYear}세) → ${reelScenes.length}/${scenes.length}장` +
              ` (미래 ${scenes.length - reelScenes.length}장은 인터랙션용으로 제외)`
          )
        }
      }
      // 나잇대별 1장만(montage.reel.onePerStage, 기본 true) — 단계별 첫 장면(scenes는 나이·장면 순서).
      if (montage.reel?.onePerStage !== false) {
        const seenAge = new Set()
        const before = reelScenes.length
        reelScenes = reelScenes.filter((s) => {
          if (seenAge.has(s.age)) return false
          seenAge.add(s.age)
          return true
        })
        logAction(`  나잇대별 1장: ${reelScenes.length}/${before}장`)
      }
      // 1차 플로우 주마등은 역순 — 현 시점부터 탄생까지 거슬러 올라간다(2026-07-30).
      // 선별(탄생~현재·나잇대별 1장)은 순방향 규칙 그대로, 합성 순서만 뒤집는다.
      reelScenes = reelScenes.slice().reverse()
      if (reelScenes.length === 0) throw new Error('릴에 넣을 장면이 없습니다')
      videoJob = { pid, kind, phase: 'concat', done: 0, total: reelScenes.length }
      logAction(`[시작] 릴 합성 시작 [${mode}]: ${manifest.profile?.name || pid}`)
      const outPath = path.join(personaDir, 'reel.mp4')
      // 클립 소스 = Firebase 정본(로컬 캐시 우선, 없으면 Storage에서 받아 채움). Firebase 미연결·문서없음이면 로컬 폴백.
      let clipPaths = reelScenes.map((s) => regenerator.cachedPath(s.id))
      if (firebaseReady) {
        try {
          const { paths, missing } = await ensureLocalClipsFromFirebase(
            manifest.profile,
            personaDir,
            {
              ids: reelScenes.map((s) => s.id),
              onProgress: (e) => (videoJob = { pid, kind, ...e })
            }
          )
          if (missing.length)
            logAction(
              `  [경고] Firebase 문서에 없는 클립 ${missing.length}개: ${missing.join(', ')}`
            )
          clipPaths = reelScenes.map((s) => paths.get(s.id) || regenerator.cachedPath(s.id))
        } catch (e) {
          logAction(`  [경고] Firebase 클립 조회 실패 — 로컬 캐시로 합성: ${e.message}`)
        }
      }
      const meta = sd
        ? await builder.concatSimple(clipPaths, outPath, {
            onProgress: (e) => (videoJob = { pid, kind, ...e })
          })
        : await builder.concat(clipPaths, outPath, {
            onProgress: (e) => (videoJob = { pid, kind, ...e })
          })
      await patchManifest(pid, {
        reel: {
          file: 'reel.mp4',
          mode,
          durationSec: meta.durationSec,
          clipCount: meta.clipCount, // 릴에 실제로 들어간 장면 수(탄생~현재만이면 30보다 적다)
          birthToCurrentOnly: montage.reel?.birthToCurrentOnly !== false,
          builtAt: new Date().toISOString(),
          rev: (manifest.reel?.rev || 0) + 1 // 캐시 버스팅
        }
      })
      videoLast = { pid, kind, ok: true, durationSec: meta.durationSec, at: Date.now() }
      logAction(`[완료] 릴 완료: ${pid} — ${meta.durationSec.toFixed(1)}s (${meta.clipCount}개)`)
      if (firebaseReady && config.firebase?.uploadGenerated !== false) {
        try {
          const up = await uploadPersonaVideos({
            profile: manifest.profile,
            personaId: pid,
            dir: personaDir,
            images: manifest.images,
            kind: 'reel',
            reelMeta: meta
          })
          logAction(`  ↑ Firebase 릴 업로드 → 'generatedVideos'/${up.key}`)
        } catch (e) {
          logAction(`  [경고] Firebase 릴 업로드 실패(로컬 보존됨): ${e.message}`)
          videoLast = { ...(videoLast || {}), firebaseWarn: `릴 업로드 실패: ${e.message}` }
        }
      }
    }
  } catch (err) {
    const cancelled = Boolean(err.cancelled) || videoCancel
    videoLast = {
      pid,
      kind,
      ok: false,
      cancelled,
      pauseKind: cancelled ? videoCancelKind : null,
      error: cancelled ? null : String(err.message || err),
      at: Date.now()
    }
    logAction(
      cancelled
        ? `[일시정지] 영상 ${videoCancelKind === 'pause' ? '일시정지' : '중단'}됨: ${kind} ${pid} (만든 클립은 캐시에 남아 재개 가능)`
        : `[실패] 영상 실패: ${kind} ${pid} — ${err.message}`
    )
  } finally {
    regenerator?.close?.()
    videoBuilding = null
    videoJob = null
    videoCancel = false
    pumpVideo() // 대기열에 남은 게 있으면 이어서
  }
}

// 사전 생성된 영상 개수(파일 기준) — UI가 "영상 N/총" 표시에 쓴다. 장면당 1개(루프 또는 Wan 클립).
function clipStatus(pid, manifest) {
  const dir = path.join(LIBRARY, pid, 'videos')
  const imgs = (manifest.images || []).filter((im) => !im.failed && !im.excluded)
  let done = 0
  for (const im of imgs) if (existsSync(path.join(dir, `${im.id}.mp4`))) done++
  return { clipsDone: done, clipsTotal: imgs.length, mode: montage.regen.mode }
}

// 큐 뷰: 아직 안 끝난 것(submitted/generating/error) + 지금 생성 중인 것.
function queueView() {
  const legacy = profiles
    .filter(
      (p) =>
        p.id === current ||
        (['submitted', 'generating', 'error'].includes(p.status) && !legacyRowHidden(p))
    )
    .map((p) => ({
      id: p.id,
      name: p.name || null,
      status: p.id === current ? 'generating' : stoppedIds.has(p.id) ? 'stopped' : p.status,
      createdAt: toMillis(p.createdAt),
      error: p.error || null
    }))
  return [...legacy, ...lifeGraphQueueRows()]
}

// cdb-crafter(인생그래프 앱) 제출 — occupation 기반 옛 스키마와 달리 문서 하나에 세션
// 최대 3개(first/second/third)가 순차로 채워진다. 세션마다 독립된 `${key}Status` 필드로
// submitted → generating → done | error 생명주기를 가진다(firestore-source.js 참조) —
// 1번 제출되면 1번 줄이, 2번 제출되면 2번 줄이 큐에 따로 뜬다. done이 되면 목록에서 빠진다
// (occupation 큐와 동일한 "아직 안 끝난 것만" 규칙).
const LIFE_GRAPH_SESSION_KEYS = ['first', 'second', 'third']
const LIFE_GRAPH_SESSION_ORDINALS = ['첫번째', '두번째', '세번째']

// 세션의 "실효 상태" — {key}Status가 없어도 {key}SubmittedAt만 있으면 submitted로 본다.
// (이 admin-server.mjs 배선 이전에 이미 제출된 문서는 SubmittedAt만 있고 Status가 없어서,
// 여기서 둘을 따로 판정하면 큐에는 "대기"로 보이는데 자동생성은 절대 못 집는 모순이 생긴다.)
function lifeGraphSessionStatus(p, key) {
  return p[`${key}Status`] || (p[`${key}SubmittedAt`] ? 'submitted' : null)
}

// 큐 삭제는 데이터를 안 지우고 {key}QueueHiddenAt만 찍는다(firestore-source.js hide* 참조).
// 숨김 이후 재제출(SubmittedAt이 더 최신)이면 행을 되살린다.
function lifeGraphRowHidden(p, key) {
  const hiddenAt = toMillis(p[`${key}QueueHiddenAt`])
  if (!hiddenAt) return false
  const submittedAt = toMillis(p[`${key}SubmittedAt`])
  return !(submittedAt && submittedAt > hiddenAt)
}

// 옛 occupation 스키마 행의 숨김 판정 — 문서 단위 queueHiddenAt, 재제출은 createdAt 비교.
function legacyRowHidden(p) {
  const hiddenAt = toMillis(p.queueHiddenAt)
  if (!hiddenAt) return false
  const createdAt = toMillis(p.createdAt)
  return !(createdAt && createdAt > hiddenAt)
}

function lifeGraphQueueRows() {
  const rows = []
  for (const p of profiles) {
    LIFE_GRAPH_SESSION_KEYS.forEach((key, i) => {
      const rowId = `${p.id}#${key}`
      const raw = rowId === current ? 'generating' : lifeGraphSessionStatus(p, key)
      if (!['submitted', 'generating', 'error'].includes(raw)) return
      if (rowId !== current && lifeGraphRowHidden(p, key)) return // 큐에서 숨긴 행(데이터는 보존)
      // 중지로 세워둔 세션은 raw가 submitted여도 '정지됨'으로 보여 재개 버튼을 붙인다(생성 버튼 대신).
      const status = rowId !== current && stoppedIds.has(rowId) ? 'stopped' : raw
      rows.push({
        id: rowId,
        kind: 'lifegraph', // admin/index.html이 이 값으로 "생성" 버튼을 붙일지 판단한다
        name: `${p.name || p.id} · ${LIFE_GRAPH_SESSION_ORDINALS[i]}`,
        status,
        createdAt: toMillis(p[`${key}SubmittedAt`]),
        error: p[`${key}Error`] || null
      })
    })
  }
  return rows
}

// error 프로필 자동 재시도: 세션당 pid별 시도 횟수를 세어 상한까지만 다시 굴린다(무한루프 방지).
const genAttempts = new Map()
const MAX_GEN_RETRIES = 2

async function maybeStartNext() {
  if (!firebaseReady || !autoOn || current) return
  // submitted 우선, 없으면 상한 안 넘은 error를 재시도 대상으로.
  let next = profiles.find(
    (p) => p.status === 'submitted' && !stoppedIds.has(p.id) && !legacyRowHidden(p)
  )
  let isRetry = false
  if (!next) {
    next = profiles.find(
      (p) =>
        p.status === 'error' &&
        !stoppedIds.has(p.id) &&
        !legacyRowHidden(p) &&
        (genAttempts.get(p.id) || 0) < MAX_GEN_RETRIES
    )
    isRetry = Boolean(next)
  }
  if (!next) return

  // current를 첫 await 이전에 동기적으로 세팅 → 재진입(스냅샷/토글) 시 중복 시작 차단.
  current = next.id
  currentInfo = {
    pid: next.id,
    // 라이브러리 디렉토리 키 — UI가 생성 중인 persona의 manifest를 실시간 폴링할 때 쓴다
    personaId: personaId(next),
    name: next.name || null,
    done: 0,
    total: 0,
    startedAt: Date.now()
  }
  next.status = 'generating' // 로컬 낙관적 갱신 — 다음 스냅샷 전까지 같은 건 재선택 방지
  if (isRetry) {
    const n = (genAttempts.get(current) || 0) + 1
    genAttempts.set(current, n)
    logAction(
      `[재실행] 실패분 자동 재시도 (${n}/${MAX_GEN_RETRIES}): ${currentInfo.name || '?'} (${current})`
    )
  } else {
    logAction(`[시작] 자동 생성 시작: ${currentInfo.name || '?'} (${current})`)
  }

  currentAbort = new AbortController() // 중지 버튼이 이걸 abort 한다
  const res = await processProfile(next, {
    config,
    outDir: LIBRARY,
    includeErrors: isRetry, // error 프로필을 claim하려면 필요
    signal: currentAbort.signal,
    log: logAction,
    onProgress: (e) => {
      if (e.type === 'image-done') {
        currentInfo.done = e.done
        currentInfo.total = e.total
      }
    }
  })
  currentAbort = null

  lastResult = {
    pid: current,
    ok: res.ok,
    cancelled: res.cancelled || false,
    error: res.error || null,
    at: Date.now()
  }
  logAction(
    res.cancelled
      ? `[일시정지] 생성 중지됨: ${current}`
      : res.ok
        ? `[완료] 자동 생성 완료: ${current}`
        : `[실패] 자동 생성 실패: ${current} — ${res.error || '(claim 실패)'}`
  )
  if (res.ok) genAttempts.delete(current) // 성공하면 재시도 카운트 리셋
  // 영상 생성은 자동 트리거하지 않는다 — 이미지 완료 후 연구자가 admin에서 "영상 생성" 버튼으로 시작한다.
  current = null
  currentInfo = null
  // 일시정지면 여기서 멈춘다(autoOn OFF → 재개하면 같은 항목을 이어서). 중지면 이 항목을
  // stoppedIds로 세워둔 채 자동생성을 이어가 다음 대기 항목으로 넘어간다. 완료·실패도 다음으로.
  const wasPause = res.cancelled && currentCancelKind === 'pause'
  currentCancelKind = 'pause' // 다음 취소 요청 대비 기본값 복원
  if (wasPause) autoOn = false
  else maybeStartNext() // 큐에 남은 게 있으면 이어서(중지 항목은 stoppedIds로 건너뜀)
}

// cdb-crafter(인생그래프 앱) 세션 생성 — occupation 큐와 달리 자동으로 안 돈다. 큐에 "대기"로
// 뜬 항목을 admin에서 "생성" 버튼으로 직접 눌러야 시작한다(/api/lifegraph/generate). 그 외엔
// maybeStartNext와 같은 current 잠금을 공유해 ComfyUI/Gemini를 두 큐가 동시에 때리지 않는다.
// 동기 부분(검증)에서 바로 던지고, 실제 생성은 기다리지 않고 백그라운드로 돌린다 — HTTP 요청이
// 수 분짜리 생성이 끝날 때까지 매달려 있지 않게(admin UI는 /api/queue 폴링으로 진행을 본다).
function startLifeGraphSession(pid, sessionKey) {
  if (!firebaseReady) throw new Error('Firebase 미연결')
  if (current) throw new Error('다른 생성이 진행 중입니다 — 끝난 뒤 다시 시도하세요')
  const p = profiles.find((x) => x.id === pid)
  if (!p) throw new Error(`프로필 없음: ${pid}`)
  if (lifeGraphSessionStatus(p, sessionKey) !== 'submitted')
    throw new Error(`이미 처리 중이거나 완료된 세션입니다: ${pid}#${sessionKey}`)

  current = `${pid}#${sessionKey}` // 첫 await 전에 동기적으로 잠가 중복 클릭을 막는다
  stoppedIds.delete(current) // 재개로 다시 시작하는 경우 '중지' 표식 해제
  currentInfo = {
    pid,
    personaId: pid, // life-graph는 personaId() 해시가 아니라 크래프터가 준 id를 그대로 라이브러리 폴더명으로 쓴다
    name: p.name || null,
    done: 0,
    total: 0,
    startedAt: Date.now()
  }
  p[`${sessionKey}Status`] = 'generating' // 로컬 낙관적 갱신 — 다음 스냅샷 전까지 재클릭 방지
  logAction(
    `[시작] 인생그래프 생성 시작(수동): ${currentInfo.name || '?'} (${pid} · ${sessionKey})`
  )

  currentAbort = new AbortController()
  ;(async () => {
    const res = await processLifeGraphSession(p, sessionKey, {
      config,
      outDir: LIBRARY,
      signal: currentAbort.signal,
      log: logAction,
      onProgress: (e) => {
        if (e.type === 'image-done') {
          currentInfo.done = e.done
          currentInfo.total = e.total
        }
      }
    })
    currentAbort = null
    lastResult = {
      pid,
      ok: res.ok,
      cancelled: res.cancelled || false,
      error: res.error || null,
      at: Date.now()
    }
    logAction(
      res.cancelled
        ? `[일시정지] 인생그래프 생성 중지됨: ${pid}`
        : res.ok
          ? `[완료] 인생그래프 생성 완료: ${pid}`
          : `[실패] 인생그래프 생성 실패: ${pid} — ${res.error || '(claim 실패)'}`
    )
    current = null
    currentInfo = null
    currentCancelKind = 'pause' // 다음 취소 요청 대비 기본값 복원
  })()
}

// 3차 플로우(분기 미래) 생성 — 유령 대화 기록(ghostTranscripts)을 재료로 alt 파노라마·분기 릴·
// 분기 장례식을 덧생성한다(processBranchedFuture). 인생그래프 세션과 같은 current 잠금을 공유하고
// 수동으로만 시작한다(POST /api/personas/{pid}/branched). 1·2차 라이브러리와 대화 기록이 전제다.
function startBranchedFuture(pid) {
  if (!firebaseReady) throw new Error('Firebase 미연결')
  if (current) throw new Error('다른 생성이 진행 중입니다 — 끝난 뒤 다시 시도하세요')
  const p = profiles.find((x) => x.id === pid)
  if (!p) throw new Error(`프로필 없음: ${pid}`)
  // branchedStatus 'generating'은 이 프로세스의 current 잠금(위)이 이미 막는다. Firestore의
  // 'generating'만 남아 있으면(서버 재시작·크래시로 중단된 흔적) 막지 말고 이어서 생성한다 —
  // 전 단계가 resume 지원(릴 성공분 스킵·aged 캐시·파노라마 성공분 스킵)이라 재실행이 곧 재개다.
  if (p.branchedStatus === 'generating')
    logAction(`[안내] 분기 미래: 이전 실행이 중단된 흔적(generating) — 이어서 생성합니다 (${pid})`)

  current = `${pid}#branched` // 첫 await 전에 동기적으로 잠가 중복 클릭을 막는다
  stoppedIds.delete(current)
  currentInfo = {
    pid,
    personaId: pid,
    name: p.name || null,
    done: 0,
    total: 0,
    startedAt: Date.now()
  }
  p.branchedStatus = 'generating' // 로컬 낙관적 갱신
  logAction(`[시작] 분기 미래(3차) 생성 시작(수동): ${currentInfo.name || '?'} (${pid})`)

  currentAbort = new AbortController()
  ;(async () => {
    const res = await processBranchedFuture(p, {
      config,
      outDir: LIBRARY,
      signal: currentAbort.signal,
      log: logAction,
      onProgress: (e) => {
        if (e.type === 'image-done') {
          currentInfo.done = e.done
          currentInfo.total = e.total
        }
      }
    })
    currentAbort = null
    lastResult = {
      pid,
      ok: res.ok,
      cancelled: res.cancelled || false,
      error: res.error || null,
      at: Date.now()
    }
    logAction(
      res.cancelled
        ? `[일시정지] 분기 미래 생성 중지됨: ${pid}`
        : res.ok
          ? `[완료] 분기 미래 생성 완료: ${pid}`
          : `[실패] 분기 미래 생성 실패: ${pid} — ${res.error || '(알 수 없음)'}`
    )
    current = null
    currentInfo = null
    currentCancelKind = 'pause'
  })()
}

// Firebase 연결 실패해도 서버는 뜬다(검토 기능만). 큐/자동생성만 비활성화.
try {
  await initFirebase({ serviceAccountPath: saPath, projectId: config.firebase?.projectId })
  firebaseReady = true
  if (!VIEW_ONLY) {
    // 이전 실행이 생성 도중 죽어 generating에 갇힌 프로필 복구 → 큐가 다시 잡고,
    // life-library의 resume이 이미 생성된 장을 건너뛰고 이어서 만든다.
    // (view-only에서는 하지 않는다 — 워커가 진행 중인 생성을 리셋해 버린다.)
    const orphans = await resetOrphanGenerating()
    if (orphans.length > 0)
      console.log(
        `[admin] 중단됐던 생성 ${orphans.length}건을 큐로 복구 (이어서 생성): ${orphans.join(', ')}`
      )
    const lgOrphans = await resetOrphanLifeGraphGenerating()
    if (lgOrphans.length > 0)
      console.log(
        `[admin] 중단됐던 인생그래프 생성 ${lgOrphans.length}건을 큐로 복구: ${lgOrphans.join(', ')}`
      )
  }
  listenProfiles((list) => {
    profiles = list
    maybeStartNext() // 인생그래프 세션은 자동 시작 없음 — admin "생성" 버튼(/api/lifegraph/generate)으로만
  })
  console.log(
    VIEW_ONLY
      ? '[admin] Firestore 큐 구독 시작 — 뷰어 모드 (생성은 워커 담당: npm run worker:listen)'
      : '[admin] Firestore 큐 구독 시작 — 자동 생성 ON (동시 1개)'
  )
} catch (err) {
  console.error(`[admin] Firebase 미연결 — 큐/자동생성 비활성화 (검토 기능만 동작): ${err.message}`)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)
  // url.pathname은 비ASCII 문자를 퍼센트 인코딩된 채로 준다(WHATWG URL이 자동 디코딩 안 함) —
  // 옛 personaId()는 해시라 늘 ASCII였지만, cdb-crafter의 personaId는 이름을 그대로 쓰므로
  // 한글이 그대로 들어간다. 디코딩 안 하면 /img, /media, /api/personas/{pid}가 실제 파일
  // 경로(한글 폴더명)와 안 맞아 ENOENT가 난다 — 여기 한 곳에서 전부 디코딩해 해결한다.
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  try {
    // GET / → 검토 UI
    if (req.method === 'GET' && parts.length === 0) {
      const html = await fs.readFile(path.join(root, 'admin/index.html'))
      return send(res, 200, html, MIME['.html'])
    }

    // GET /img/{pid}/{...경로} → 라이브러리 이미지 (릴 사진 _reel/ 하위 경로 포함)
    if (req.method === 'GET' && parts[0] === 'img' && parts.length >= 3) {
      const personaRoot = path.normalize(path.join(LIBRARY, parts[1]))
      const file = path.normalize(path.join(personaRoot, parts.slice(2).join('/')))
      if (!file.startsWith(personaRoot)) return send(res, 403, { error: 'forbidden' }) // 경로 탈출 차단
      const data = await fs.readFile(file)
      return send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream')
    }

    // GET /media/{pid}/{...경로} → 영상(Range 지원). 릴=reel.mp4, 클립=videos/<id>.mp4
    if (req.method === 'GET' && parts[0] === 'media' && parts.length >= 3) {
      const personaRoot = path.normalize(path.join(LIBRARY, parts[1]))
      const rel = parts.slice(2).map(decodeURIComponent).join('/')
      const abs = path.normalize(path.join(personaRoot, rel))
      if (!abs.startsWith(personaRoot)) return send(res, 403, { error: 'forbidden' }) // 경로 탈출 차단
      return serveFile(req, res, abs, MIME[path.extname(abs)] || 'application/octet-stream')
    }

    // GET /api/queue → 제출 큐 + 자동생성 상태 + 현재 진행 (어드민 상단 패널이 폴링)
    if (req.method === 'GET' && url.pathname === '/api/queue') {
      // view-only: 생성 주체가 워커라 이 프로세스의 currentInfo가 비어 있다 —
      // Firestore의 generating 문서에서 합성해 "생성 중" 표시와 실시간 보기를 살린다.
      // (진행률 done/total은 워커 프로세스 안에만 있어 0으로 남는다.)
      let info = currentInfo
      let last = lastResult
      if (!info && VIEW_ONLY) {
        const gen = profiles.find((p) => p.status === 'generating')
        if (gen) {
          info = {
            pid: gen.id,
            personaId: personaId(gen),
            name: gen.name || null,
            done: 0,
            total: 0,
            startedAt: toMillis(gen.generationStartedAt)
          }
        }
      }
      if (VIEW_ONLY) {
        // 완료 감지도 Firestore에서 합성 — 워커가 끝낸 프로필이 검토 목록에 자동 등장하게.
        for (const p of profiles) {
          const at = toMillis(p.updatedAt)
          if (p.status === 'done' && at && (!last || at > last.at))
            last = { pid: p.id, ok: true, error: null, at }
        }
      }
      return send(res, 200, {
        firebaseReady,
        viewOnly: VIEW_ONLY,
        autoOn,
        current,
        currentInfo: info,
        lastResult: last,
        queue: queueView(),
        video: { building: videoBuilding, queue: videoQueue, job: videoJob, last: videoLast },
        regenAll: { job: regenJob, last: regenLast },
        reelPhotos: { job: reelPhotoJob, queue: reelPhotoQueue, last: reelPhotoLast },
        funeral: { job: funeralJob, queue: funeralQueue, last: funeralLast },
        grave: { job: graveJob, queue: graveQueue, last: graveLast }
      })
    }

    // POST /api/autogen { on: boolean } → 자동생성 ON/OFF 토글
    if (req.method === 'POST' && url.pathname === '/api/autogen') {
      if (VIEW_ONLY)
        return send(res, 400, {
          error: '뷰어 모드에서는 자동 생성을 켤 수 없다 (생성은 워커 담당)'
        })
      const { on } = await readBody(req)
      autoOn = Boolean(on)
      logAction(`자동 생성 ${autoOn ? 'ON' : 'OFF (일시정지)'}`)
      if (autoOn) maybeStartNext()
      return send(res, 200, { autoOn })
    }

    // POST /api/stop { kind: 'pause'|'stop' } → 진행 중인 이미지 생성 취소. 진행분은 저장되고
    // status는 submitted로 되돌아간다(둘 다 재개 가능). 차이는 그 다음:
    //   pause: autoOn을 끄고 여기서 멈춘다 → 재개하면 같은 항목을 이어서.
    //   stop : 이 항목을 stoppedIds로 세워두고 자동생성을 이어가 다음 대기 항목으로 넘어간다.
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      if (!current || !currentAbort)
        return send(res, 200, { stopped: false, note: '진행 중인 생성 없음' })
      const { kind = 'pause' } = await readBody(req)
      currentCancelKind = kind === 'stop' ? 'stop' : 'pause'
      if (currentCancelKind === 'stop') stoppedIds.add(current) // 자동 재선택에서 제외
      logAction(
        `${currentCancelKind === 'stop' ? '[중지]' : '[일시정지]'} 요청 → ${currentInfo?.name || current}`
      )
      currentAbort.abort()
      return send(res, 200, { stopped: true, kind: currentCancelKind, pid: current })
    }

    // POST /api/resume { id } → '중지'로 세워둔 항목을 다시 활성화한다. 진행분은 이미 저장돼 있어
    // 남은 장면부터 이어서 만든다(life-library resume). occupation이면 자동 큐가, lifegraph면
    // 즉시 수동 시작으로 이어간다.
    if (req.method === 'POST' && url.pathname === '/api/resume') {
      if (VIEW_ONLY)
        return send(res, 400, { error: '뷰어 모드에서는 재개 불가 (생성은 워커 담당)' })
      if (!firebaseReady) return send(res, 400, { error: 'Firebase 미연결' })
      if (current)
        return send(res, 400, { error: '다른 생성이 진행 중입니다 — 끝난 뒤 다시 시도하세요' })
      const { id } = await readBody(req)
      if (!id) return send(res, 400, { error: 'id 필요' })
      stoppedIds.delete(id)
      logAction(`[시작] 재개 요청: ${id} (중지 해제)`)
      if (id.includes('#')) {
        const [rpid, rkey] = id.split('#')
        try {
          startLifeGraphSession(rpid, rkey)
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
      } else {
        if (!autoOn) autoOn = true // 재개하려면 자동생성이 켜져 있어야 큐가 집는다
        maybeStartNext()
      }
      return send(res, 200, { resumed: true, id })
    }

    // POST /api/video/stop { kind: 'pause'|'stop' } → 진행 중인 영상(클립) 생성 중지.
    // 만든 클립은 캐시에 남아 "이어서 생성"으로 재개 가능. pause·stop은 라벨만 다르다(둘 다 클립 보존).
    if (req.method === 'POST' && url.pathname === '/api/video/stop') {
      if (!videoBuilding)
        return send(res, 200, { stopped: false, note: '진행 중인 영상 작업 없음' })
      const { kind = 'stop' } = await readBody(req)
      videoCancelKind = kind === 'pause' ? 'pause' : 'stop'
      videoCancel = true
      logAction(
        `[일시정지] 영상 ${videoCancelKind === 'pause' ? '일시정지' : '중단'} 요청 → ${videoBuilding.pid}`
      )
      return send(res, 200, { stopped: true, pid: videoBuilding.pid })
    }

    // POST /api/reel-photos/stop → 진행 중인 릴 사진 생성 중지(진행분은 manifest에 남아 재실행 시
    // 이어짐). 대기열의 다음 항목은 계속 진행된다 — 대기 항목까지 비우려면 { clearQueue: true }.
    if (req.method === 'POST' && url.pathname === '/api/reel-photos/stop') {
      const { clearQueue = false } = await readBody(req).catch(() => ({}))
      const clearedCount = clearQueue ? reelPhotoQueue.length : 0
      if (clearQueue) reelPhotoQueue = []
      if (!reelPhotoJob)
        return send(res, 200, {
          stopped: false,
          cleared: clearedCount,
          note: clearedCount ? `대기열 ${clearedCount}건 비움` : '진행 중인 릴 사진 생성 없음'
        })
      logAction(
        `[중지] 릴 사진 생성 중지 요청 → ${reelPhotoJob.name}${clearedCount ? ` (대기 ${clearedCount}건도 비움)` : ' (대기열은 이어서 진행)'}`
      )
      reelPhotoAbort?.abort()
      return send(res, 200, { stopped: true, pid: reelPhotoJob.pid, cleared: clearedCount })
    }

    // POST /api/funeral/stop → 진행 중인 장례식 생성 중지(진행분은 manifest에 남아 재실행 시 이어짐).
    // 대기열까지 비우려면 { clearQueue: true }.
    if (req.method === 'POST' && url.pathname === '/api/funeral/stop') {
      const { clearQueue = false } = await readBody(req).catch(() => ({}))
      const clearedCount = clearQueue ? funeralQueue.length : 0
      if (clearQueue) funeralQueue = []
      if (!funeralJob)
        return send(res, 200, {
          stopped: false,
          cleared: clearedCount,
          note: clearedCount ? `대기열 ${clearedCount}건 비움` : '진행 중인 장례식 생성 없음'
        })
      logAction(`[중지] 장례식 생성 중지 요청 → ${funeralJob.name}`)
      funeralAbort?.abort()
      return send(res, 200, { stopped: true, pid: funeralJob.pid, cleared: clearedCount })
    }

    // POST /api/grave/stop → 진행 중인 장지 생성 중지(진행분은 manifest에 남아 재실행 시 이어짐).
    if (req.method === 'POST' && url.pathname === '/api/grave/stop') {
      const { clearQueue = false } = await readBody(req).catch(() => ({}))
      const clearedCount = clearQueue ? graveQueue.length : 0
      if (clearQueue) graveQueue = []
      if (!graveJob)
        return send(res, 200, {
          stopped: false,
          cleared: clearedCount,
          note: clearedCount ? `대기열 ${clearedCount}건 비움` : '진행 중인 장지 생성 없음'
        })
      logAction(`[중지] 장지 생성 중지 요청 → ${graveJob.name}`)
      graveAbort?.abort()
      return send(res, 200, { stopped: true, pid: graveJob.pid, cleared: clearedCount })
    }

    // POST /api/regen-all/stop → 진행 중인 전체 재생성 중지(현재 장면까지 마치고 멈춤).
    if (req.method === 'POST' && url.pathname === '/api/regen-all/stop') {
      if (!regenJob) return send(res, 200, { stopped: false, note: '진행 중인 전체 재생성 없음' })
      regenAbort = true
      logAction(`[중지] 전체 재생성 중지 요청 → ${regenJob.name}`)
      return send(res, 200, { stopped: true, pid: regenJob.pid })
    }

    // POST /api/retry { id } → 실패(error) 프로필을 다시 생성 대기(submitted)로. 재시도 카운트도 리셋.
    if (req.method === 'POST' && url.pathname === '/api/retry') {
      if (VIEW_ONLY)
        return send(res, 400, { error: '뷰어 모드에서는 재실행 불가 (생성은 워커 담당)' })
      if (!firebaseReady) return send(res, 400, { error: 'Firebase 미연결' })
      const { id } = await readBody(req)
      if (!id) return send(res, 400, { error: 'id 필요' })
      try {
        // 인생그래프 세션(id = `${personaId}#${sessionKey}`)은 문서 하나에 세션이 최대 3개라
        // 상태가 `${key}Status` 필드에 있다. id를 그대로 문서 ID로 넘기면 없는 문서를
        // update하게 되어 실패한다 — 삭제 핸들러와 같은 방식으로 갈라준다.
        if (id.includes('#')) {
          const [rpid, rkey] = id.split('#')
          if (!LIFE_GRAPH_SESSION_KEYS.includes(rkey))
            return send(res, 400, { error: `알 수 없는 세션 키: ${rkey}` })
          await setLifeGraphSessionStatus(rpid, rkey, 'submitted', { [`${rkey}Error`]: null })
        } else {
          await updateProfileFields(id, { status: 'submitted', error: null })
        }
      } catch (err) {
        logAction(`[재실행] 재실행 실패: ${id} — ${err.message}`)
        return send(res, 400, { error: `재실행 실패: ${err.message}` })
      }
      genAttempts.delete(id)
      if (!autoOn) autoOn = true // 재실행하려면 자동생성이 켜져 있어야 한다
      logAction(`[재실행] 수동 재실행 요청: ${id} (submitted로 되돌림)`)
      maybeStartNext()
      return send(res, 200, { queued: true, id })
    }

    // POST /api/queue/delete { id } → 큐에서 이 줄을 지운다(잘못 들어온 제출·테스트·중복 정리).
    //   id에 '#'이 있으면 인생그래프 세션 한 개만 문서에서 제거(같은 사람의 다른 세션은 유지),
    //   없으면 profiles 문서 자체를 삭제한다.
    // 생성 중인 항목은 거절한다 — 워커가 그 문서를 계속 업데이트하므로 먼저 중지해야 한다.
    // 이미 만들어진 생성물(이미지·영상·manifest·로컬 library/)은 지우지 않는다: 이건 '큐 정리'다.
    if (req.method === 'POST' && url.pathname === '/api/queue/delete') {
      if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 삭제 불가' })
      if (!firebaseReady) return send(res, 400, { error: 'Firebase 미연결' })
      const { id } = await readBody(req)
      if (!id) return send(res, 400, { error: 'id 필요' })
      if (current === id || (id.includes('#') ? current === id.split('#')[0] : false))
        return send(res, 400, { error: '생성 중인 항목입니다 — 먼저 중지한 뒤 삭제하세요' })
      try {
        // 큐 삭제 = 목록에서 숨기기만. Firestore 데이터(세션 본문·문서)는 절대 안 지운다
        // — 2026-08-18 큐 정리로 이영호 first 인생그래프가 통째로 유실된 사고의 재발 방지.
        let removed
        if (id.includes('#')) {
          const [dpid, dkey] = id.split('#')
          if (!LIFE_GRAPH_SESSION_KEYS.includes(dkey))
            return send(res, 400, { error: `알 수 없는 세션 키: ${dkey}` })
          removed = await hideLifeGraphSessionRow(dpid, dkey)
        } else {
          removed = await hideProfileRow(id)
        }
        stoppedIds.delete(id)
        genAttempts.delete(id)
        logAction(
          removed
            ? `[삭제] 큐에서 숨김(데이터는 보존): ${id}`
            : `[삭제] 숨김 요청했으나 문서 없음: ${id}`
        )
        return send(res, 200, { deleted: removed, id })
      } catch (err) {
        return send(res, 400, { error: err.message })
      }
    }

    // POST /api/lifegraph/generate { id } → id는 "personaId#sessionKey"(큐 목록의 id와 동일).
    // 인생그래프 세션은 자동 생성이 없으므로 이 버튼이 유일한 시작 지점이다.
    if (req.method === 'POST' && url.pathname === '/api/lifegraph/generate') {
      if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 생성 불가' })
      if (!firebaseReady) return send(res, 400, { error: 'Firebase 미연결' })
      const { id } = await readBody(req)
      const [pid, sessionKey] = String(id || '').split('#')
      if (!pid || !sessionKey)
        return send(res, 400, { error: 'id 필요 (형식: personaId#sessionKey)' })
      try {
        startLifeGraphSession(pid, sessionKey)
      } catch (err) {
        return send(res, 400, { error: err.message })
      }
      return send(res, 200, { started: true, id })
    }

    // POST /api/future-journey/upload { personaId } — 인생그래프 요약 업로드(수동 버튼).
    // 이미 생성돼 manifest에 있는 미래 릴 두 벌(future=부정미래 / branched=긍정미래)의 이미지
    // URL + 한국어 title·30자 설명을 futureLifeJourneyGraph에 올린다. 자동 업로드(생성 직후)를
    // 놓친 기존 참가자나, 캡션을 다시 뽑고 싶을 때 쓴다. 없는 벌은 건너뛴다.
    if (req.method === 'POST' && url.pathname === '/api/future-journey/upload') {
      if (!firebaseReady) return send(res, 400, { error: 'Firebase 미연결' })
      const { personaId: fjPid } = await readBody(req)
      if (!fjPid) return send(res, 400, { error: 'personaId 필요' })
      let m
      try {
        m = await readManifest(fjPid)
      } catch {
        return send(res, 404, { error: `persona 없음: ${fjPid}` })
      }
      const gclient = new GeminiClient({
        apiKey: await resolveGeminiApiKey(config.gemini),
        model: config.gemini.model,
        textModel: config.gemini.textModel,
        timeoutMs: config.timeoutMs
      })
      const out = {}
      for (const variant of ['future', 'branched']) {
        const key = variant === 'branched' ? 'positive' : 'negative'
        try {
          out[key] = await uploadFutureLifeJourney({
            profile: m.profile,
            personaId: fjPid,
            dir: path.join(LIBRARY, fjPid),
            reelPhotos: m[reelManifestKey(variant)] || [],
            gclient,
            variant,
            log: logAction
          })
        } catch (err) {
          out[key] = { error: String(err.message || err) }
        }
      }
      logAction(
        `[요약] 인생그래프 요약 업로드(${fjPid}) — 부정 ${out.negative?.count ?? 0}장 / 긍정 ${out.positive?.count ?? 0}장`
      )
      return send(res, 200, out)
    }

    // ── 세션 참가자(연구자용 "로그인") ────────────────────────────────
    // 4창 런타임은 이 선택(_session.json)을 읽어 해당 참가자의 생애를 재생한다.
    // 선택은 오직 여기(연구자 admin)에서만 이뤄진다 — 4창에는 선택 화면이 뜨지 않는다.

    // POST /api/runtime/phase { target } → 런타임 서버 국면 바로가기 프록시.
    // admin 페이지는 런타임(8788)과 다른 오리진이라 서버가 대신 전달한다.
    if (req.method === 'POST' && url.pathname === '/api/runtime/phase') {
      const body = await readBody(req)
      try {
        const r = await fetch(`${RUNTIME_URL}/api/session/phase`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {})
        })
        const out = await r.json().catch(() => ({}))
        if (r.ok) logAction(`[세션] 국면 바로가기 → ${body?.target}`)
        return send(res, r.status, out)
      } catch (e) {
        return send(res, 502, {
          error: `런타임 서버 연결 실패(${RUNTIME_URL}) — 4창 런타임이 켜져 있는지 확인: ${e.message}`
        })
      }
    }

    // POST /api/runtime/replay-voice → 마지막 에이전트 발화 다시 재생(촬영용) 프록시.
    if (req.method === 'POST' && url.pathname === '/api/runtime/replay-voice') {
      await readBody(req)
      try {
        const r = await fetch(`${RUNTIME_URL}/api/voice/replay`, { method: 'POST' })
        const out = await r.json().catch(() => ({}))
        if (r.ok) logAction(`[세션] 음성 다시 재생 → ${String(out.text || '').slice(0, 40)}`)
        return send(res, r.status, out)
      } catch (e) {
        return send(res, 502, {
          error: `런타임 서버 연결 실패(${RUNTIME_URL}) — 4창 런타임이 켜져 있는지 확인: ${e.message}`
        })
      }
    }

    // /api/runtime/ghost-pinned → 고정 큐레이션(유령이 보여줄 장면 나이 고정) 프록시.
    if (url.pathname === '/api/runtime/ghost-pinned') {
      const body = req.method === 'POST' ? await readBody(req) : null
      try {
        const r = await fetch(`${RUNTIME_URL}/api/ghost/pinned`, {
          method: req.method,
          ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
        })
        const out = await r.json().catch(() => ({}))
        if (r.ok && req.method === 'POST')
          logAction(`[세션] 고정 큐레이션 ${out.pinned ? '설정' : '해제'}`)
        return send(res, r.status, out)
      } catch (e) {
        return send(res, 502, {
          error: `런타임 서버 연결 실패(${RUNTIME_URL}) — 4창 런타임이 켜져 있는지 확인: ${e.message}`
        })
      }
    }

    // GET /api/session → 현재 세션 참가자
    if (req.method === 'GET' && url.pathname === '/api/session') {
      return send(res, 200, (await readSession(LIBRARY)) || { personaId: null })
    }

    // POST /api/session { personaId, experience? } → 세션 참가자 설정. 런타임이 IDLE이면 즉시 반영된다.
    // experience: 'first'(1차 체험, 기본) | 'second'(2차 체험 — 분기 미래 릴·장례식. 유령 대화는 동일).
    if (req.method === 'POST' && url.pathname === '/api/session') {
      const { personaId: pid, experience } = await readBody(req)
      if (!pid) return send(res, 400, { error: 'personaId 필요' })
      // 다른 머신에서 로컬이 비어 있으면 정본에서 자동 복원 — 4창 런타임이 재생할 미디어까지 채운다.
      await ensurePersonaLocal(pid).catch(() => {})
      let manifest
      try {
        manifest = await readManifest(pid)
      } catch {
        return send(res, 404, { error: `persona 없음: ${pid}` })
      }
      const sel = await writeSession(LIBRARY, {
        personaId: pid,
        name: manifest.profile?.name || null,
        experience
      })
      // 세션 포인터 정본(Firestore 'runtime/session') 미러 — 다른 머신에서 도는 설치 런타임도
      // 이 지정을 따라간다. selectedAt을 로컬과 동일하게 실어 중복 트리거를 막는다(best-effort).
      if (firebaseReady)
        await setRuntimeSession(sel).catch((e) => logAction(`세션 정본 미러 실패: ${e.message}`))
      logAction(
        `[세션] 세션 참가자 설정 → ${sel.name || pid} (${sel.experience === 'second' ? '2차 체험' : '1차 체험'})`
      )
      return send(res, 200, sel)
    }

    // DELETE /api/session → 세션 나가기(선택 해제). 런타임은 IDLE 대기로 복귀.
    if (req.method === 'DELETE' && url.pathname === '/api/session') {
      await clearSession(LIBRARY)
      // 정본에도 해제를 기록(personaId:null) — 다른 머신 런타임이 IDLE로 복귀한다(best-effort).
      if (firebaseReady)
        await setRuntimeSession({ personaId: null }).catch((e) =>
          logAction(`세션 정본 미러 실패: ${e.message}`)
        )
      logAction('[세션] 세션 나가기 — 선택 해제')
      return send(res, 200, { personaId: null })
    }

    // GET /api/personas → persona 목록
    if (req.method === 'GET' && url.pathname === '/api/personas') {
      // 합집합: 로컬 library(캐시) ∪ Firebase 정본(제출 전부 포함). personaId 로 병합.
      const byPid = new Map()

      // 1) 로컬 — 디스크에 있는 것(리뷰/재생성 즉시 가능)
      for (const dirent of await fs.readdir(LIBRARY, { withFileTypes: true }).catch(() => [])) {
        if (!dirent.isDirectory()) continue
        try {
          const m = await readManifest(dirent.name)
          // pid는 폴더명이 진실이다 — manifest.personaId 필드는 릴이 파노라마보다 먼저 돈 경우
          // p-해시로 어긋나 있을 수 있고(reel-photos.js derivePersonaId), 그 값을 따르면
          // 같은 Firestore 문서에 빈 껍데기 폴더가 이중으로 물린다.
          byPid.set(dirent.name, {
            personaId: dirent.name,
            name: m.profile?.name || null,
            createdAt: m.createdAt || null,
            workflow: m.workflow || null,
            total: (m.images || []).length,
            local: true,
            cloud: false,
            imageCount: (m.images || []).length,
            videoCount: 0,
            reel: false,
            status: null,
            sessions: null,
            docKey: null
          })
        } catch {
          /* manifest 없는 디렉토리는 건너뜀 */
        }
      }

      // 2) Firebase 정본 — 병합/추가(다른 머신에서도 전체 명단이 뜨게)
      if (firebaseReady) {
        try {
          for (const fp of await firebasePersonaList()) {
            if (!fp.personaId) continue
            const cur = byPid.get(fp.personaId)
            if (cur) {
              cur.cloud = true
              cur.docKey = fp.docKey
              cur.videoCount = fp.videoCount
              cur.reel = fp.reel
              cur.status = fp.status
              cur.sessions = fp.sessions
              if (fp.imageCount > cur.imageCount) cur.imageCount = fp.imageCount
            } else {
              byPid.set(fp.personaId, {
                personaId: fp.personaId,
                name: fp.name,
                createdAt: fp.createdAt,
                workflow: null,
                total: fp.imageCount,
                local: false,
                cloud: true,
                imageCount: fp.imageCount,
                videoCount: fp.videoCount,
                reel: fp.reel,
                status: fp.status,
                sessions: fp.sessions,
                hasManifest: fp.hasManifest,
                docKey: fp.docKey
              })
            }
          }
        } catch (err) {
          logAction(`Firebase 명단 조회 실패: ${err.message}`)
        }
      }

      return send(res, 200, [...byPid.values()])
    }

    // /api/personas/{pid}...
    if (parts[0] === 'api' && parts[1] === 'personas' && parts[2]) {
      const pid = parts[2]

      // POST /api/personas/{pid}/hydrate → Firebase 정본에서 로컬 library/{pid} 복원(수동 "받기").
      if (req.method === 'POST' && parts[3] === 'hydrate') {
        if (!firebaseReady) return send(res, 400, { error: 'Firebase 미연결' })
        const entry = (await firebasePersonaList()).find((p) => p.personaId === pid)
        if (!entry || !entry.hasManifest)
          return send(res, 404, { error: `Firebase에 정본 manifest가 없다: ${pid}` })
        const result = await hydratePersona(entry.docKey)
        logAction(
          `[다운로드] hydrate: ${entry.name || pid} (이미지 ${result.images}, reel ${result.reel ? '○' : '×'})`
        )
        return send(res, 200, { ok: true, ...result })
      }

      if (req.method === 'GET' && parts.length === 3) {
        const generating = isGeneratingPersona(pid)
        let m = null
        if (localPersonaExists(pid)) {
          // 로컬 캐시 — 같은 머신 생성이면 장마다 갱신되므로 이 자체가 실시간이다.
          m = await readManifest(pid)
        } else if (firebaseReady && generating) {
          // 원격 뷰어가 생성 중인 persona를 볼 때: hydrate(미디어 다운로드)하면 한 번 찍고 굳어
          // 실시간이 안 되므로, Firebase 정본 manifest를 매 폴링마다 직접 조회해 최신 장면을 준다.
          // (이미지 바이트는 정본에 없으므로 원격에선 그림이 비어 보일 수 있다 — manifest만 실시간.)
          const entry = (await firebasePersonaList()).find((p) => p.personaId === pid)
          if (entry?.hasManifest) m = await fetchPersonaManifest(entry.docKey).catch(() => null)
        } else if (firebaseReady) {
          // 완료된 다른 머신 persona → 정본에서 로컬로 복원(manifest+미디어)해 리뷰가 되게 한다.
          await ensurePersonaLocal(pid).catch(() => {})
          if (localPersonaExists(pid)) m = await readManifest(pid)
        }
        if (!m) {
          // 아직 첫 장면 전(생성 중)이면 부드러운 대기 응답, 아니면 없음(404).
          if (generating) return send(res, 200, { personaId: pid, images: [], _pending: true })
          return send(res, 404, { error: `아직 manifest가 없습니다: ${pid}` })
        }
        m._clipStatus = clipStatus(pid, m) // 로컬 캐시 기준 진행도 (영상 패널 표시용)
        // Firebase 정본 상태(☁) — 로컬 캐시와 별개로 "Firebase에 실제로 올라간 수"를 보여준다.
        if (firebaseReady) {
          try {
            const fb = await fetchPersonaVideos(m.profile)
            m._firebase = {
              clips: fb?.videos?.length || 0,
              reel: Boolean(fb?.reel),
              total: (m.images || []).filter((i) => !i.failed).length
            }
          } catch {
            m._firebase = null
          }
        }
        return send(res, 200, m)
      }

      // 장면 피드 — 노출 단(threads-prototype 등)이 소비하는 목록.
      // 별도 승인 절차 없이 전 장이 기본 노출된다. 문제 장은 재생성으로 그 자리에서 교체.
      if (req.method === 'GET' && parts[3] === 'approved') {
        const m = await readManifest(pid)
        return send(
          res,
          200,
          m.images.map((i) => ({
            id: i.id,
            age: i.age,
            file: i.file,
            url: `/img/${pid}/${i.file}`
          }))
        )
      }

      // 성별 수정: { gender: 'male'|'female'|null } — 자동 감지가 틀렸을 때 어드민이 바로잡는다.
      // manifest의 성별과 장면 프롬프트를 새 성별로 재구성한다.
      // 이미 생성된 이미지는 그대로 두므로, 틀리게 나온 장은 재생성해야 반영된다.
      // Firestore 프로필에도 역동기화한다.
      if (req.method === 'POST' && parts[3] === 'gender') {
        const { gender = null } = await readBody(req)
        if (![null, 'male', 'female'].includes(gender))
          return send(res, 400, { error: "gender는 'male'|'female'|null 이어야 함" })
        const manifest = await readManifest(pid)
        manifest.profile = { ...(manifest.profile || {}), gender }
        manifest.gender = { ...(manifest.gender || {}), value: gender, source: 'manual' }
        // 성별을 바꿔 프롬프트를 재조합하되, 생성 때 붙였던 얼굴 앵커 접두어(prefixForEntry)는 유지한다 —
        // 안 그러면 성별 수정 한 번에 나이 변환/실물 참조 지시가 통째로 날아가 재생성이 얼굴 기반을 잃는다.
        for (const img of manifest.images || [])
          img.prompt =
            prefixForEntry(img) + composeScenePromptFor(manifest.workflow, manifest.profile, img)
        await writeManifest(pid, manifest, ['profile']) // 성별 수정은 profile의 소유자
        if (firebaseReady && manifest.profile.id) {
          await updateProfileFields(manifest.profile.id, { gender }).catch((err) =>
            logAction(`Firestore 성별 역동기화 실패 (${manifest.profile.id}): ${err.message}`)
          )
        }
        const LABEL = { male: '남성', female: '여성', null: '미지정' }
        logAction(`${pid}  성별 수정 → ${LABEL[gender ?? 'null']}`)
        return send(res, 200, {
          ok: true,
          gender,
          note: '성별이 수정되고 프롬프트가 갱신되었습니다. 잘못 생성된 장은 재생성하세요.'
        })
      }

      // 제출 사진 목록(2026-08-13): 본인 사진 교체 모달의 재료 — 이 참가자가 Firebase에 올린 사진을
      // 전부 모아 /img URL 목록으로 준다. Firestore 문서의 photoURLs(occupation)와 각 세션 점 사진
      // (collectStagePhotoURLs)을 _photo-picker/로 내려받는다(_input의 photo-N 얼굴 앵커를 덮지 않게
      // 폴더 분리 — downloadPhotos는 항상 photo-0..N으로 쓴다). 로컬 _input·_stage-photos도 합친다.
      if (req.method === 'GET' && parts[3] === 'photos') {
        if (!(await ensurePersonaLocal(pid).catch(() => false)))
          return send(res, 404, { error: `persona 없음: ${pid}` })
        const personaDir = path.join(LIBRARY, pid)
        const IMG_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp'])
        const listDir = async (rel, label) => {
          const files = await fs.readdir(path.join(personaDir, rel)).catch(() => [])
          return files
            .filter(
              (f) => IMG_EXT.has(path.extname(f).toLowerCase()) && !f.startsWith('00-admin-face')
            )
            .sort()
            .map((f) => ({ file: `${rel}/${f}`, url: `/img/${pid}/${rel}/${f}`, source: label }))
        }
        if (firebaseReady) {
          try {
            const manifest = await readManifest(pid).catch(() => null)
            const doc = profiles.find((p) => p.id === (manifest?.profile?.id || pid)) || null
            if (doc) {
              const urls = new Set(Array.isArray(doc.photoURLs) ? doc.photoURLs : [])
              for (const k of ['first', 'second', 'third'])
                if (doc[k])
                  for (const u of Object.values(collectStagePhotoURLs(doc[k], doc))) urls.add(u)
              const wanted = [...urls]
              const pickerDir = path.join(personaDir, '_photo-picker')
              const have = (await fs.readdir(pickerDir).catch(() => [])).length
              if (wanted.length && have < wanted.length)
                await downloadPhotos({ id: pid, photoURLs: wanted }, pickerDir)
            }
          } catch (e) {
            logAction(`${pid}  [경고] 제출 사진 다운로드 실패(로컬 캐시만 표시): ${e.message}`)
          }
        }
        const photos = [
          ...(await listDir('_photo-picker', 'Firebase 제출 사진')),
          ...(await listDir('_input', '생성 시 레퍼런스')),
          ...(await listDir('_stage-photos', '시기별 제출 사진'))
        ]
        return send(res, 200, { photos })
      }

      // 본인 얼굴 사진 교체(2026-08-13): 가족 사진에서 다른 인물(예: 딸)이 얼굴 앵커로 잡혔을 때,
      // 어드민이 본인 단독 사진을 올려 모든 생성의 얼굴 기준을 바꾼다. body { image: dataURL } 또는 { reset: true }.
      // 저장: _input/00-admin-face.<ext> — 릴·장례식의 _input 정렬 스캔에서 첫 후보('0'<'p')가 되고,
      // manifest.referenceImage.local(재생성 폴백)과 manifest.profile.photos[0](분기 미래 faceRef)도 이 파일로.
      // 이전 얼굴로 만들어진 파생 캐시(_aged 나이 앵커, funeral/portrait*.png 영정)를 비워 다음
      // 장례식 생성(force)·전체 재생성이 새 얼굴로 다시 만들게 한다 — 이미지 자체는 기존 버튼으로 돌린다.
      if (req.method === 'POST' && parts[3] === 'face') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 수정 불가' })
        const { image = null, images = null, reset = false } = await readBody(req)
        if (!(await ensurePersonaLocal(pid).catch(() => false)))
          return send(res, 404, { error: `persona 없음: ${pid}` })
        const manifest = await readManifest(pid)
        const personaDir = path.join(LIBRARY, pid)
        const inputDir = path.join(personaDir, '_input')
        const invalidateFaceCaches = async () => {
          await fs
            .rm(path.join(personaDir, '_aged'), { recursive: true, force: true })
            .catch(() => {})
          for (const f of ['portrait.png', 'portrait-future.png'])
            await fs.rm(path.join(personaDir, 'funeral', f), { force: true }).catch(() => {})
        }
        const removeAdminFace = async () => {
          const olds = (await fs.readdir(inputDir).catch(() => [])).filter((f) =>
            f.startsWith('00-admin-face')
          )
          for (const f of olds) await fs.rm(path.join(inputDir, f), { force: true }).catch(() => {})
          if (manifest.profile?.photos)
            manifest.profile.photos = manifest.profile.photos.filter(
              (p) => !path.basename(String(p)).startsWith('00-admin-face')
            )
        }

        if (reset) {
          await removeAdminFace()
          if (manifest.referenceImageOriginal) {
            manifest.referenceImage = manifest.referenceImageOriginal
            delete manifest.referenceImageOriginal
          }
          delete manifest.adminFace
          await invalidateFaceCaches()
          await writeManifest(pid, manifest)
          logAction(`${pid}  본인 사진 교체 해제 — 원본 제출 사진 기준 복귀 (영정·나이 앵커 캐시 비움)`)
          return send(res, 200, { ok: true, reset: true })
        }

        // 1~2장 — 배열(images: 제출 사진 크롭 모달) 또는 단일(image: PC 파일 업로드 하위호환).
        // 첫 장이 대표(얼굴 앵커 1순위 00-admin-face), 둘째는 00-admin-face-2로 예비 보관
        // (파이프라인들은 첫 후보만 싣는다 — 둘째는 첫 장이 유실됐을 때의 폴백·기록용).
        const list = (Array.isArray(images) && images.length ? images : image ? [image] : []).slice(
          0,
          2
        )
        if (!list.length) return send(res, 400, { error: 'image 또는 images가 필요합니다' })
        const parsed = []
        for (const im of list) {
          const dm = /^data:(image\/(png|jpe?g|webp));base64,(.+)$/.exec(String(im || ''))
          if (!dm) return send(res, 400, { error: 'image는 png/jpeg/webp data URL이어야 함' })
          const buf = Buffer.from(dm[3], 'base64')
          if (!buf.length || buf.length > 20 * 1024 * 1024)
            return send(res, 400, { error: '이미지가 비었거나 20MB를 넘습니다' })
          parsed.push({
            buf,
            ext: dm[1] === 'image/png' ? 'png' : dm[1] === 'image/webp' ? 'webp' : 'jpg'
          })
        }
        await fs.mkdir(inputDir, { recursive: true })
        await removeAdminFace()
        const facePaths = []
        for (let i = 0; i < parsed.length; i++) {
          const p = path.join(
            inputDir,
            `00-admin-face${i === 0 ? '' : `-${i + 1}`}.${parsed[i].ext}`
          )
          await fs.writeFile(p, parsed[i].buf)
          facePaths.push(p)
        }
        // 원본 기준은 한 번만 보관(연속 교체해도 최초 제출 사진으로 되돌릴 수 있게).
        if (!manifest.referenceImageOriginal && manifest.referenceImage)
          manifest.referenceImageOriginal = manifest.referenceImage
        manifest.referenceImage = { local: facePaths[0] }
        manifest.profile = manifest.profile || {}
        manifest.profile.photos = [...facePaths, ...(manifest.profile.photos || [])]
        manifest.adminFace = {
          file: path.relative(personaDir, facePaths[0]),
          files: facePaths.map((p) => path.relative(personaDir, p)),
          uploadedAt: new Date().toISOString(),
          bytes: parsed.reduce((s, p) => s + p.buf.length, 0)
        }
        await invalidateFaceCaches()
        await writeManifest(pid, manifest, ['profile']) // 본인 사진 교체는 profile.photos의 소유자
        logAction(
          `${pid}  본인 사진 교체 (${parsed.length}장, ${(manifest.adminFace.bytes / 1024).toFixed(0)}KB) — 영정·나이 앵커 캐시 비움, 이후 생성/재생성은 이 얼굴 기준`
        )
        return send(res, 200, {
          ok: true,
          file: manifest.adminFace.file,
          files: manifest.adminFace.files,
          note: '영정·나이 앵커 캐시를 비웠습니다. 장례식은 "새로 생성", 파노라마·릴은 전체 재생성을 실행해야 반영됩니다.'
        })
      }

      // 재생성: { id, distance?, pro? } — 동기 처리(장당 ~15초). distance=true면 거리감 강조 프롬프트,
      // pro=true면 pro 모델로 21:9 생성 후 4:1 중앙 크롭.
      if (req.method === 'POST' && parts[3] === 'regen') {
        const { id, distance, pro } = await readBody(req)
        logAction(`${pid}  [재실행] ${distance ? '거리감 ' : ''}${pro ? 'Pro ' : ''}재생성 시작  장면 ${id}`)
        const result = await regenerate(pid, id, { distance, pro })
        logAction(
          `${pid}  [재실행] 재생성 완료  장면 ${id}  (${(result.entry.elapsedMs / 1000).toFixed(1)}s${result.entry.seed != null ? `, seed ${result.entry.seed}` : ''})`
        )
        return send(res, 200, result)
      }

      // 영상화 제외 토글: { id, excluded } — excluded:true면 그 장면은 클립 생성·릴 합성·최종
      // 재생목록(library-loader)에서 전부 빠진다. 파노라마 이미지·manifest 기록은 그대로 남아
      // 언제든 해제할 수 있다.
      if (req.method === 'POST' && parts[3] === 'exclude') {
        const { id, excluded } = await readBody(req)
        const m = await readManifest(pid)
        const entry = (m.images || []).find((im) => im.id === id)
        if (!entry) return send(res, 404, { error: `장면 없음: ${id}` })
        if (excluded) entry.excluded = true
        else delete entry.excluded // 해제 시 키 자체를 지워 manifest를 깨끗하게 유지
        await writeManifest(pid, m)
        logAction(`${pid}  장면 ${id} 영상화 ${excluded ? '제외' : '제외 해제'}`)
        return send(res, 200, { ok: true, entry })
      }

      // 전체 재생성: persona의 전 장면을 순차 재생성(백그라운드). 진행은 /api/queue의 regenAll로 폴링.
      if (req.method === 'POST' && parts[3] === 'regen-all') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 재생성 불가' })
        try {
          await startRegenAll(pid)
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
        return send(res, 200, { started: true, pid })
      }

      // GET /api/personas/{pid}/transcript → 유령 대화 기록(ghostTranscripts) 유무.
      // admin UI가 "분기 미래 생성" 버튼 게이트로 쓴다 — 1차 체험(유령 대화)이 있어야 재료가 있다.
      if (req.method === 'GET' && parts[3] === 'transcript') {
        if (!firebaseReady) return send(res, 200, { exists: false, turns: 0 })
        try {
          const doc = profiles.find((x) => x.id === pid || personaId(x) === pid)
          let t = null
          if (doc) t = await fetchGhostTranscript(doc)
          else {
            const m = await readManifest(pid).catch(() => null)
            if (m?.profile) t = await fetchGhostTranscript(m.profile)
          }
          return send(res, 200, {
            exists: Boolean(t?.turns?.length),
            turns: t?.turns?.length || 0,
            flow: t?.flow || null,
            ended: Boolean(t?.ended)
          })
        } catch (err) {
          return send(res, 400, { error: err.message })
        }
      }

      // POST /api/personas/{pid}/branched → 3차 플로우(분기 미래) 생성 시작.
      // 유령 대화 기록 기반으로 alt 파노라마 + 분기 릴 + 분기 장례식(이미지)을 덧생성한다.
      // 인생그래프 세션과 같은 current 잠금 — 진행은 /api/queue 폴링으로 본다.
      if (req.method === 'POST' && parts[3] === 'branched') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 생성 불가' })
        try {
          startBranchedFuture(pid)
        } catch (err) {
          return send(res, 400, { error: err.message })
        }
        return send(res, 200, { started: true, pid })
      }

      // 릴 사진(3:4 필름스트립) 생성/재생성 — 대기열 등록(여러 명 연달아 눌러도 순차 실행).
      // 진행은 /api/queue의 reelPhotos로 폴링. body { force: true }면 그 판의 릴을 비우고
      // 전부 새로(기본은 빠진/실패 장만 채움). { variant: 'past'|'future' }로 어느 릴인지 고른다
      // (없으면 past — 기존 클라이언트 호환).
      if (req.method === 'POST' && parts[3] === 'reel-photos') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 생성 불가' })
        const { force = false, variant = 'past' } = await readBody(req)
        const v = normalizeReelVariant(variant)
        try {
          const position = enqueueReelPhotos(pid, { force, variant: v })
          return send(res, 200, { queued: true, pid, force, variant: v, position })
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
      }

      // 장례식 워크플로우 — 승인 게이트 4단계. 진행은 /api/queue의 funeral로 폴링,
      // 상태·히스토리는 manifest.funeral / manifest.funeralFuture(persona 조회에 포함)로 본다.
      // 모든 엔드포인트는 body의 { variant: 'present'|'future' }로 어느 장례식인지 고른다
      // (없으면 present — 기존 클라이언트 호환).

      // ① POST /funeral { force, variant, pro } → 이미지(파노라마) 생성 대기열 등록. force=새 rev 재생성(승인 리셋).
      // pro=true면 pro 모델로 21:9 생성 후 4:1 중앙 크롭(주마등 파노라마의 'Pro 생성'과 동일 방식).
      if (req.method === 'POST' && parts[3] === 'funeral' && parts.length === 4) {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 생성 불가' })
        const { force = false, variant = 'present', pro = false } = await readBody(req)
        const v = normalizeVariant(variant)
        try {
          const position = enqueueFuneral(pid, { force, stage: 'image', variant: v, pro })
          return send(res, 200, { queued: true, pid, force, variant: v, stage: 'image', position })
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
      }

      // ② POST /funeral/approve { variant } → 검토된 이미지를 승인. 이후에만 영상화 버튼이 동작한다.
      if (req.method === 'POST' && parts[3] === 'funeral' && parts[4] === 'approve') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 승인 불가' })
        const { variant = 'present' } = await readBody(req).catch(() => ({}))
        const vkey = funeralManifestKey(variant)
        const manifest = await readManifest(pid)
        const f = manifest[vkey]
        if (!f?.image)
          return send(res, 400, {
            error: `승인할 ${funeralVariantLabel(variant)} 이미지가 없습니다`
          })
        f.approved = true
        f.approvedAt = new Date().toISOString()
        if (!f.video && f.status !== 'video') f.status = 'review' // 구버전 상태 정규화
        await writeManifest(pid, manifest, [vkey])
        logAction(
          `[완료] ${funeralVariantLabel(variant)} 이미지 승인: ${manifest.profile?.name || pid} (rev ${f.rev}) — 영상화 가능`
        )
        return send(res, 200, {
          approved: true,
          pid,
          variant: normalizeVariant(variant),
          rev: f.rev
        })
      }

      // ③ POST /funeral/video { force } → 승인된 이미지를 Wan2.2로 영상화(대기열 등록).
      // force=이미 영상이 있어도 같은 rev의 영상만 다시 생성(승인 유지, 이전 영상은 videoHistory로) —
      // 모션 프롬프트·Wan 파라미터를 고쳐가며 영상만 반복 튜닝하는 용도.
      if (req.method === 'POST' && parts[3] === 'funeral' && parts[4] === 'video') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 생성 불가' })
        const { force = false, variant = 'present' } = await readBody(req)
        const v = normalizeVariant(variant)
        const manifest = await readManifest(pid)
        const f = manifest[funeralManifestKey(v)]
        if (!f?.image)
          return send(res, 400, {
            error: `${funeralVariantLabel(v)} 이미지가 없습니다 — 먼저 생성하세요`
          })
        if (!f.approved)
          return send(res, 400, { error: '이미지 승인이 필요합니다 — 먼저 승인하세요' })
        try {
          const position = enqueueFuneral(pid, { stage: 'video', force, variant: v })
          return send(res, 200, { queued: true, pid, variant: v, stage: 'video', force, position })
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
      }

      // ④ POST /funeral/upload → 완료된 이미지+영상을 Firebase(Storage + 'generatedFunerals')에 저장.
      // 자동 업로드 없음 — 이 버튼이 유일한 저장 지점이다. 결과는 manifest.funeral.firebase에 기록.
      if (req.method === 'POST' && parts[3] === 'funeral' && parts[4] === 'upload') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 저장 불가' })
        if (!firebaseReady) return send(res, 400, { error: 'Firebase 미연결' })
        const { variant = 'present' } = await readBody(req).catch(() => ({}))
        const v = normalizeVariant(variant)
        const manifest = await readManifest(pid)
        const f = manifest[funeralManifestKey(v)]
        if (!f?.image)
          return send(res, 400, { error: `저장할 ${funeralVariantLabel(v)} 이미지가 없습니다` })
        if (!f.video) return send(res, 400, { error: '영상화가 끝나야 저장할 수 있습니다' })
        try {
          const up = await uploadPersonaFuneral({
            profile: manifest.profile,
            personaId: manifest.personaId || pid,
            dir: path.join(LIBRARY, pid),
            funeral: f,
            variant: v
          })
          f.firebase = {
            uploadedAt: new Date().toISOString(),
            rev: up.rev,
            imageUrl: up.imageUrl,
            videoUrl: up.videoUrl
          }
          await writeManifest(pid, manifest, [funeralManifestKey(v)])
          logAction(
            `[Firebase] ${funeralVariantLabel(v)} 저장: ${manifest.profile?.name || pid} (rev ${up.rev}) → 'generatedFunerals'/${up.key}`
          )
          return send(res, 200, { uploaded: true, pid, variant: v, ...up })
        } catch (e) {
          return send(res, 500, { error: `Firebase 저장 실패: ${e.message}` })
        }
      }

      // ── 장지(안식처) 파노라마 — funeral과 같은 4단계. variant: 'present'(1차) | 'branched'(2차 체험) ──
      // ① POST /grave { force, variant } → 이미지 생성 대기열 등록. force=새 rev 재생성(승인 리셋).
      if (req.method === 'POST' && parts[3] === 'grave' && parts.length === 4) {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 생성 불가' })
        const { force = false, variant = 'present' } = await readBody(req).catch(() => ({}))
        try {
          const position = enqueueGrave(pid, { force, stage: 'image', variant })
          return send(res, 200, { queued: true, pid, force, stage: 'image', variant, position })
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
      }

      // ② POST /grave/approve { variant } → 검토된 이미지를 승인.
      if (req.method === 'POST' && parts[3] === 'grave' && parts[4] === 'approve') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 승인 불가' })
        const { variant = 'present' } = await readBody(req).catch(() => ({}))
        const manifest = await readManifest(pid)
        const g = manifest[graveManifestKey(variant)]
        if (!g?.image)
          return send(res, 400, { error: `승인할 ${graveVariantLabel(variant)} 이미지가 없습니다` })
        g.approved = true
        g.approvedAt = new Date().toISOString()
        if (!g.video && g.status !== 'video') g.status = 'review'
        await writeManifest(pid, manifest, [graveManifestKey(variant)])
        logAction(
          `[완료] ${graveVariantLabel(variant)} 이미지 승인: ${manifest.profile?.name || pid} (rev ${g.rev}) — 영상화 가능`
        )
        return send(res, 200, { approved: true, pid, variant, rev: g.rev })
      }

      // ③ POST /grave/video { force, variant } → 승인된 이미지를 Wan2.2로 영상화(대기열 등록).
      if (req.method === 'POST' && parts[3] === 'grave' && parts[4] === 'video') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 생성 불가' })
        const { force = false, variant = 'present' } = await readBody(req).catch(() => ({}))
        const manifest = await readManifest(pid)
        const g = manifest[graveManifestKey(variant)]
        if (!g?.image)
          return send(res, 400, {
            error: `${graveVariantLabel(variant)} 이미지가 없습니다 — 먼저 생성하세요`
          })
        if (!g.approved)
          return send(res, 400, { error: '이미지 승인이 필요합니다 — 먼저 승인하세요' })
        try {
          const position = enqueueGrave(pid, { stage: 'video', force, variant })
          return send(res, 200, { queued: true, pid, stage: 'video', force, variant, position })
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
      }

      // ④ POST /grave/upload { variant } → 완료된 이미지+영상을 Firebase(generatedFunerals)에 저장.
      if (req.method === 'POST' && parts[3] === 'grave' && parts[4] === 'upload') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 저장 불가' })
        if (!firebaseReady) return send(res, 400, { error: 'Firebase 미연결' })
        const { variant = 'present' } = await readBody(req).catch(() => ({}))
        const manifest = await readManifest(pid)
        const g = manifest[graveManifestKey(variant)]
        if (!g?.image)
          return send(res, 400, { error: `저장할 ${graveVariantLabel(variant)} 이미지가 없습니다` })
        if (!g.video) return send(res, 400, { error: '영상화가 끝나야 저장할 수 있습니다' })
        try {
          const up = await uploadPersonaGrave({
            profile: manifest.profile,
            personaId: manifest.personaId || pid,
            dir: path.join(LIBRARY, pid),
            grave: g,
            variant
          })
          g.firebase = {
            uploadedAt: new Date().toISOString(),
            rev: up.rev,
            imageUrl: up.imageUrl,
            videoUrl: up.videoUrl
          }
          await writeManifest(pid, manifest, [graveManifestKey(variant)])
          logAction(
            `[Firebase] ${graveVariantLabel(variant)} 저장: ${manifest.profile?.name || pid} (rev ${up.rev}) → 'generatedFunerals'/${up.key}`
          )
          return send(res, 200, { uploaded: true, pid, variant, ...up })
        } catch (e) {
          return send(res, 500, { error: `Firebase 저장 실패: ${e.message}` })
        }
      }

      // 영상(클립) 생성 — 전 장면을 Wan 클립으로. 비동기 큐 등록(오래 걸림). 진행은 /api/queue의 video로 폴링.
      if (req.method === 'POST' && parts[3] === 'clips') {
        await readManifest(pid) // 존재 확인 (없으면 throw → 404/500)
        enqueueVideo(pid, 'clips')
        return send(res, 200, { queued: true, pid, kind: 'clips' })
      }

      // 영상 단건 재생성 — { id }: 그 장면 클립만 강제 재생성해 로컬·Firebase 같은 경로에
      // 덮어쓴다(이전 판 미보존). 비동기 큐 등록, 진행은 /api/queue의 video로 폴링.
      if (req.method === 'POST' && parts[3] === 'clip-regen') {
        if (VIEW_ONLY) return send(res, 400, { error: '뷰어 모드에서는 재생성 불가' })
        const { id } = await readBody(req)
        if (!id) return send(res, 400, { error: 'id가 필요합니다' })
        const m = await readManifest(pid)
        const entry = (m.images || []).find((im) => im.id === id)
        if (!entry) return send(res, 404, { error: `장면 없음: ${id}` })
        if (entry.failed || entry.excluded)
          return send(res, 400, { error: '실패·영상 제외 장면은 영상화할 수 없습니다' })
        enqueueVideo(pid, 'clip', { sceneId: id })
        return send(res, 200, { queued: true, pid, kind: 'clip', id })
      }

      // 주마등 릴 합성 — Firebase 정본 클립(없으면 로컬)으로 90초 릴 합성.
      if (req.method === 'POST' && parts[3] === 'reel') {
        await readManifest(pid) // 존재 확인
        enqueueVideo(pid, 'reel')
        return send(res, 200, { queued: true, pid, kind: 'reel' })
      }

      // 이어서 생성 — 큐가 끊긴 경우 Firebase 정본에 저장된 클립만큼 회수하고 부족분만 생성 → 재업로드.
      if (req.method === 'POST' && parts[3] === 'resume-clips') {
        await readManifest(pid) // 존재 확인
        enqueueVideo(pid, 'resume')
        return send(res, 200, { queued: true, pid, kind: 'resume' })
      }
    }

    send(res, 404, { error: 'not found' })
  } catch (err) {
    send(res, 500, { error: String(err.message || err) })
  }
})

server.listen(PORT, () => {
  console.log(
    `[admin] http://localhost:${PORT}  (library: ${LIBRARY}, workflow: ${config.workflow}` +
      `${['gemini', 'hybrid', 'seamfix'].includes(config.workflow) ? `, gemini: ${config.gemini?.model}` : ''}` +
      `${config.workflow === 'gemini' ? '' : `, comfyui: ${config.host}`})`
  )
})
