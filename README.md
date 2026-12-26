# Agent Orchestrator v0.1.1

Trimiți un task o singură dată. Claude Code implementează, testele rulează în sandbox, Codex face review read-only, iar defectele dovedite se întorc la Claude pentru cel mult două runde de corecție.

```
teste inițiale -> IMPLEMENT (Claude) -> TEST -> REVIEW (Codex) -> raport
                        ^                | pică      | defect dovedit
                        +--- FIX (max 2) +-----------+
```

Dacă testele pică, se trece direct la corecție, fără review. Un task consumă între 2 și 6 apeluri la modele, plus reluările.

## Instalare

Necesită Node 24+, Git, `bwrap`, `claude` autentificat cu abonamentul și `codex` autentificat cu ChatGPT. Nu există dependențe npm sau build.

```bash
cd ~/Projects/agent-orchestrator
npm test          # agenți falși, nu consumă cotă
alias orch="node $HOME/Projects/agent-orchestrator/src/orch.ts"   # opțional
```

Înainte de folosire verifică în Claude Code, cu `/usage-credits`, că nu ai credite plătite active. Orchestratorul elimină cheile API din mediu și refuză loginul API, dar nu poate vedea această setare a contului.

## Utilizare

```bash
orch run --repo ~/Projects/x --test "npm test" --task-file task.md
orch run --repo ~/Projects/x --test "npx playwright test" --image referinta.png "Aliniază antetul la referință"
orch status [id]
orch resume <id> [--answer "răspunsul tău"]
```

Repo-ul trebuie să nu aibă modificări necomise. Rezultatul rămâne în working tree, fără commit. Raportul, starea și logurile complete sunt în `runs/<id>/`.

| Stare | Exit | Ce faci |
|---|---|---|
| `ready_for_human` | 0 | Citești diff-ul și decizi |
| `blocked` | 2 | Citești motivul din raport. Nu se reia |
| `paused` | 3 | Limită de utilizare (reiei mai târziu) sau o întrebare (`--answer`) |
| `interrupted` | 130 | `resume` |
| `failed` | 1 | Rezolvi cauza, apoi `resume` |

Modelele, effort-ul, rundele și timeout-urile se schimbă în `config.json`.

## Permisiuni

- **Claude** are doar unelte de fișiere, limitate la repo (`--restricted`), fără shell și fără servere MCP.
- **Codex** rulează cu `--sandbox read-only`, fără configurația, regulile și serverele MCP personale. Un hash verifică după review că fișierele nu s-au schimbat.
- **Comanda de test** o dai tu. Rulează în `bwrap` fără rețea, cu `$HOME` ascuns (în afară de repo, `~/.nvm` și browserele Playwright) și `.git` read-only. Serverele pe `127.0.0.1` funcționează. Instalează dependențele dinainte.
- Nu există commit, push, merge sau deploy și nici trecere automată la alt model.

## Vizual

Imaginile date cu `--image` ajung la ambii agenți. Capturile și testele de regresie se fac cu Playwright, prin comanda de test. Raportul păstrează aprobarea artistică în așteptare, indiferent de teste.

## Demo și comparația cu fluxul manual

```bash
examples/make-demo.sh /tmp/demo-auto
orch run --repo /tmp/demo-auto --test "npm test" --task-file examples/task.md
```

| Același task (`examples/task.md`) | Timp total | Apeluri | Tokeni in / cache / out | Intervenții |
|---|---|---|---|---|
| Orchestrator, 26 dec. 2026 | 33 s | 2 | 20017 / 54006 / 3276 | 0 |
| Manual | *de măsurat* | | | |

Pentru rândul manual creează alt repo cu `make-demo.sh`, fă același task cu copy-paste între agenți, cu aceleași modele, și cronometrează. Este o singură rulare pe un task mic, nu o estimare generală.

## Context Mode și RTK: testate, neintegrate (26 dec. 2026)

Demo-ul și `examples/task.md`, aceleași modele, două rulări per variantă. Toate cele șase implementări au trecut 31 de cazuri `parseDuration` verificate separat.

| Rulare | Intrare necache | Cache creat | Cache citit | Ieșire | Apeluri | Timp | Output unelte Claude / Codex |
|---|---|---|---|---|---|---|---|
| A1 actual | 13498 | 4919 | 40546 | 3250 | 2 | 32 s | 2,1 / 3,2 KB |
| A2 actual | 14202 | 5171 | 54092 | 3458 | 2 | 34 s | 2,1 / 4,2 KB |
| B1 Context Mode 2.2.25 | 14862 | 5187 | 58258 | 3336 | 2 | 36 s | 2,1 / 6,0 KB |
| B2 Context Mode 2.2.25 | 15006 | 5197 | 58329 | 3206 | 2 | 35 s | 2,1 / 6,0 KB |
| C1 RTK 1.4.0 (`rtk-oss`, reviewer) | 3433 | 4955 | 65391 | 3221 | 2 | 33 s | 2,1 / 6,1 KB |
| C2 RTK 1.4.0 (`rtk-oss`, reviewer) | 14615 | 4735 | 54140 | 3046 | 2 | 34 s | 2,1 / 5,7 KB |

Review pe un diff cu trei defecte plantate, o rulare per variantă: toate au găsit toate trei.

- **Context Mode:** ambele CLI îl pot apela (smoke test), dar în benchmark nu l-a folosit niciunul. Fără `ctx_execute` și fără hook-uri nu are ce economisi. Nu am testat varianta cu ele: `ctx_execute` rulează cod arbitrar.
- **RTK:** `git diff` compactat a tăiat linii, inclusiv zona cu defectele. Reviewerul a cerut apoi și diff-ul integral, deci a citit 20 KB față de 8 KB. `rtk test` a pierdut numele testului picat și cauza, iar `recall` nu a păstrat nimic pe disc read-only.
- **Serena, QMD, ast-grep:** neinstalate. Pe un proiect de două fișiere nu au ce demonstra. `rg` era deja folosit de Codex.

Concluzia este doar pentru taskuri mici. Cu două rulări și variație de 25% în A, diferențele mici nu pot fi măsurate. Merită reevaluat când outputul uneltelor ajunge la zeci de KB; `node examples/measure.mjs runs/<id>` arată asta. Un server MCP trebuie pus în `bwrap` propriu, pentru că `--sandbox read-only` al Codex nu a fost verificat ca acoperindu-l.

## Limitări

- Dacă Claude respinge un finding fără să modifice nimic, rularea se oprește ca `blocked`, cu explicația lui.
- Logurile de test lungi ajung trunchiate în prompt, cu marcaj. Copia integrală din `runs/<id>/inputs/` poate fi citită de implementator.
- Limita de utilizare este recunoscută după textul erorii. Un mesaj necunoscut dă `failed`, care se poate relua la fel.
- Fișierele ignorate de Git nu apar în diff, raport sau verificarea prin hash.
- Claude nu poate instala pachete sau rula comenzi.

## Rollback

În repo-ul țintă, raportul dă commit-ul de bază și fișierele modificate. Restaurează selectiv cu `git restore <fișier>` și șterge manual fișierele noi, marcate cu `?`.

Orchestratorul nu modifică nicio configurație globală. Pentru dezinstalare șterge directorul `~/Projects/agent-orchestrator` și alias-ul, dacă l-ai adăugat.
