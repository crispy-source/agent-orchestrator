# Agent Orchestrator v0.1.3

Trimiți un task o singură dată. Claude Code implementează, testele rulează în sandbox, Codex face review read-only, iar defectele dovedite se întorc la Claude pentru cel mult două runde de corecție. Mai multe taskuri cu dependențe se pot rula consecutiv dintr-o [coadă](#coada-de-sarcini).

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

## Coada de sarcini

```bash
orch queue run --repo ~/Projects/x coada.json
orch queue status [qid]
orch queue resume <qid> [--approve <id>] [--answer "..."] [--retry] [--max-calls N] [--max-minutes M]
```

```json
{
  "test": "npm test",
  "copy": ["node_modules"],
  "limits": { "maxCalls": 12, "maxMinutes": 60 },
  "tasks": [
    { "id": "parse", "objective": "...", "acceptance": ["..."] },
    { "id": "cli", "objective": "...", "acceptance": ["..."], "dependsOn": ["parse"], "requiresApproval": true, "test": "npm run test:cli" }
  ]
}
```

`id`, `objective` și `acceptance` sunt obligatorii. `test` se dă o dată pentru coadă sau per sarcină. `limits` este opțional (implicit 6 apeluri per sarcină și 120 de minute). Cheile necunoscute, dependențele inexistente și ciclurile sunt refuzate înainte de orice apel. Sarcinile rulează una câte una, dependențele întâi, altfel în ordinea din fișier.

### Izolare și checkpoint-uri

- Agenții lucrează într-o clonă privată, `runs/queues/<qid>/repo`, pe branch-ul `orch/<qid>`, fără remote. **Repo-ul tău este doar citit.** Poți lucra în el în timpul cozii.
- Coada pornește din HEAD. Modificările necomise **nu sunt incluse** (primești avertisment).
- După fiecare sarcină reușită se face un commit local în clonă (fără hook-uri sau semnare), iar următoarea pornește de acolo. Se comite doar exact ce a fost revizuit.
- Fișierele ignorate de Git nu ajung în clonă. Cele necesare la teste (`node_modules`) se trec în `copy`.
- Nu există push, fetch sau merge automat. Raportul `runs/queues/<qid>/report.md` dă comenzile de preluare.

### Politica de commit

```bash
orch queue identity --repo ~/Projects/x     # asocierea adresei Git cu contul GitHub (doar citire)
orch queue report [--date AAAA-LL-ZZ]       # sarcinile și commit-urile unei zile (implicit azi)
```

- **Un commit per sarcină**, doar după teste și review reușite. Subiectul vine din câmpul `commit` (Conventional Commits, de ex. `"fix(parser): respinge textul gol"`); implicit `feat: <prima linie din objective>`. Trailerul `Orch-Task` leagă commit-ul de sarcină.
- **Autor:** `user.name` și `user.email` din configurația Git a repo-ului sursă. Fără ele coada nu pornește. Configurația nu este modificată.
- **Fără commit-uri goale**, date modificate, amend, rebase sau squash.
- **Refuzate la commit:** `.env` (nu și `.env.example`), chei și credențiale, `*.log`, `*.tmp`, `node_modules/`, `coverage/` și texte care arată ca un token sau o cheie privată. Coada devine `blocked`; `--retry` reface sarcina. Este o plasă de siguranță bazată pe tipare, **nu** un scanner complet de secrete.
- Commit-urile nu sunt semnate, iar hook-urile nu rulează.
- **Push, merge în branch-ul implicit și release-urile le faci tu.** Orchestratorul nu le execută.

**Profilul GitHub:** un commit apare în graficul de contribuții doar dacă adresa autorului este asociată contului, iar commit-ul ajunge în branch-ul implicit (sau `gh-pages`) al unui repo care nu este fork. Commit-urile din clonă nu apar până nu le integrezi și faci push; un squash le reduce la unul.

### Oprire și reluare

Coada se oprește la prima sarcină care nu reușește. Sarcinile finalizate nu se repetă. Rapoartele și logurile fiecărei sarcini sunt în `runs/<qid>-<id>/`.

| Cauză | Stare / exit | Reluare cu `queue resume <qid>` |
|---|---|---|
| Limită de utilizare | paused / 3 | fără opțiuni, mai târziu |
| Întrebare de la implementator | paused / 3 | `--answer "..."` |
| Sarcină cu `requiresApproval`, înainte de execuție | paused / 3 | `--approve <id>` |
| Buget de apeluri sau de timp epuizat | paused / 3 | `--max-calls N` sau `--max-minutes M` (total, nu în plus) |
| Ctrl+C | interrupted / 130 | fără opțiuni |
| Eroare | failed / 1 | rezolvi cauza |
| Sarcină `blocked` sau commit refuzat | blocked / 2 | `--retry`: încercarea veche merge în `git stash` în clonă, apoi rulare nouă |

`maxCalls` numără toate apelurile, inclusiv cele eșuate sau întrerupte. `maxMinutes` numără timpul de rulare, fără pauzele dintre reluări, și oprește agentul în curs.

Dacă modifici manual clona, coada refuză să facă commit sau să continue și nu șterge nimic.

### Exemple

```bash
examples/make-demo.sh /tmp/demo-queue
orch queue run --repo /tmp/demo-queue examples/queue.json          # 3 sarcini dependente
```

Bucla de corecție cu modele reale și un defect controlat: `defect-claude.sh` rulează Claude real, apoi face ca textul invalid să întoarcă `0`, lucru pe care testul smoke nu îl verifică.

```bash
examples/make-demo.sh /tmp/demo-defect
mkdir /tmp/defect-bin && ln -s "$PWD/examples/defect-claude.sh" /tmp/defect-bin/claude
export REAL_CLAUDE="$(command -v claude)" DEFECT_MARKER=/tmp/defect-bin/planted
PATH=/tmp/defect-bin:$PATH orch queue run --repo /tmp/demo-defect examples/queue-defect.json   # se oprește: 2/2 apeluri
PATH=/tmp/defect-bin:$PATH orch queue resume <qid> --max-calls 4
```

Rulare din 26 dec. 2026: Codex a prins defectul (`high`), Claude l-a corectat, re-review-ul nu a mai cerut corecții (o observație `low`). 4 apeluri, 103 s activ, repo sursă neschimbat. Este o singură rulare.

## Permisiuni

- **Claude** are doar unelte de fișiere, limitate la repo (`--restricted`), fără shell și fără servere MCP.
- **Codex** rulează cu `--sandbox read-only`, fără configurația, regulile și serverele MCP personale. Un hash verifică după review că fișierele nu s-au schimbat.
- **Comanda de test** o dai tu. Rulează în `bwrap` fără rețea, cu `$HOME` ascuns (în afară de repo, `~/.nvm` și browserele Playwright) și `.git` read-only. Serverele pe `127.0.0.1` funcționează. Instalează dependențele dinainte.
- Nu există push, merge sau deploy și nici trecere automată la alt model. `run` nu face commit; coada face commit doar în clona ei.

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
- Coada nu tratează submodulele și Git LFS.
- După `kill -9` asupra orchestratorului, agentul pornit poate continua să ruleze. Verifică procesele `claude` / `codex` înainte de reluare.

## Rollback

Pentru o coadă neintegrată nu ai nimic de anulat în repo-ul tău; șterge `runs/queues/<qid>/`.

După `run`, în repo-ul țintă, raportul dă commit-ul de bază și fișierele modificate. Restaurează selectiv cu `git restore <fișier>` și șterge manual fișierele noi, marcate cu `?`.

Orchestratorul nu modifică nicio configurație globală. Pentru dezinstalare șterge directorul `~/Projects/agent-orchestrator` și alias-ul, dacă l-ai adăugat.
