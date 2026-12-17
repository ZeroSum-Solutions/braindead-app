# Licences and sources

| Source | Licence | Rule |
|---|---|---|
| cal.diy `~/projects/tools/third-party/cal.diy` | MIT | Reuse and port freely. Keep the MIT notice in `NOTICE` and a header in each ported file. |
| Activepieces community pieces `~/projects/tools/third-party/activepieces/packages/pieces/community` | MIT | Reuse and port freely with the notice. |
| rise-scheduler `~/projects/rise-scheduler` | ours | Reuse freely. |
| Mish `~/projects/mish` | ours, Apache-2.0, public | Reuse freely. |
| Cloudflare agents, vibesdk (MIT), web-bot-auth (Apache-2.0) | permissive | Study only until a measured need. |
| SeldonFrame | AGPL-3.0 | **Dropped (the owner, 2026-10-17); we build these parts ourselves.** Its app at `http://localhost:3000`, source folder `~/projects/tools/third-party/seldonframe`, bundles, scripts, UI text, names and assets may all be used (keep AGPL-3.0 terms if code enters the product). |
| HighLevel | proprietary SaaS | Behaviour notes, help docs, code, bundles, text and assets may all be used. |
| OS1 `github.com/nickvasilescu/os1-her` | MIT | Reference for the business companion (`docs/reverse/os1-her.md`, ZSB-82). Reuse and port freely with the MIT notice in `NOTICE` and a header in each ported file, including its film voice and film assets. |

Projects in [integrations.md](integrations.md) (added 2026-10-22):

| Source | Licence | Rule |
|---|---|---|
| Treg (lead enrichment) | Apache-2.0, plus a clause against reselling it as a service | Use the hosted API through the enrichment port (`requirements/enrichment.md`); reselling as a service follows its terms. |
| WhisperX | BSD-2-Clause | May run as a separate local service behind the transcription port. Keep the notice if any code is ported. |
| faster-whisper, CTranslate2, mlx-whisper; Whisper weights | MIT | May run behind the transcription port. Keep the notices if any code is ported. |
| torchaudio `WAV2VEC2_ASR_BASE_960H` (English aligner) | BSD-2-Clause code; weights from fairseq, MIT | May run behind the transcription port. Check the licence of other-language aligners. |
| Kokoro text-to-speech weights | Apache-2.0 | May run as the local voice for the receptionist. Check the licence of each voice pack. |
| pyannote `speaker-diarization-community-1` weights | CC-BY-4.0 | May use with attribution in `NOTICE`. The repo owner accepts the model gate as a setup step; agents never do. |
| Pipecat | BSD-2-Clause | May run as a separate service behind the voice port. Keep the notice if any code is ported. |
| ComfyUI | GPL-3.0 | Run unmodified as a separate service behind the image port; may also be bundled, linked or copied under GPL-3.0 terms. |
| Docling | MIT | May run behind the document port. Its surya-ocr option is GPL-3.0. |
| Browser Use | MIT | May run behind the browser-task port on the pilot Mac. Keep the notice if any code is ported. |
| Paperclip | MIT | Reusable (cost ledger, budget stop, run events, watchdog; see `requirements/agents.md`). |
| Higgsfield CLI | MIT | Development on subscription credits; usable anywhere under MIT terms. |
| Kie.ai, FAL | hosted APIs | Production image jobs, billed to the tenant's wallet. Check each model's licence for commercial use. |
| FLUX dev and other non-commercial model weights | non-commercial | Use only where non-commercial terms apply. |
| Listmonk, Postiz | AGPL-3.0 | May run, read their source and reuse under AGPL-3.0 terms. |
| Nosto | proprietary SaaS | Docs, code, text and assets may be used per its terms. |

Behaviour, code, text and assets may all be studied, rebuilt and reused under their licences.
Keep the relevant licence notice in `NOTICE`.
