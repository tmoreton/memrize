# When should memory search return nothing?

A note about printing gallery maps came back for “Who folds the gallery maps?” The newer rules require evidence of folding. They also distinguish a pressure gauge from a person who pressures a kiln.

Each test searches 28 synthetic notes in SQLite. For 24 searches we check whether the first title is correct. For 12 unanswered questions any returned title counts as a false match. The tables show the first title returned, with “None” for an empty result. The scripts print up to five titles for every search.

We used failures from both sets to improve the search rules. These are regression checks. They measure local retrieval, excluding live embeddings, model responses and network latency. The [MCP benchmark](https://memrize.ai/guides/memory-benchmark) runs separately.

Bold returned titles indicate a mismatch.

## Reproduce the comparison

Use a fresh clone and Node.js 22.13 or newer. All three revisions use the same test inputs. Check the JSON `digest` for each set before comparing runs.

- Before at [`3387010`](https://github.com/tmoreton/memrize/commit/3387010744b41170084963bc03e1ffb14b99a9c9)
- Word and phrase checks at [`67ee257`](https://github.com/tmoreton/memrize/commit/67ee2571bd7628452e7281e86a65e405ef01a24c)
- Action and subject checks at [`268f04b`](https://github.com/tmoreton/memrize/commit/268f04b9ab470915b7d895d820dd18adba7fa23c)

```sh
git clone https://github.com/tmoreton/memrize.git
cd memrize
for revision in 3387010 67ee257 268f04b; do
  git checkout --detach "$revision" || exit 1
  npm ci || exit 1
  for suite in queries precision; do
    node "scripts/benchmark-$suite.mjs" > "$revision-$suite.json" || exit 1
  done
done
```

## Separate questions

[Inspect the notes and scoring script](https://github.com/tmoreton/memrize/blob/268f04b9ab470915b7d895d820dd18adba7fa23c/scripts/benchmark-queries.mjs) · Input digest `a4968c68a9bfa22e5f7d11f27dabe8dff64069512dfca0c127db510f03dc651e`

| Rule change | Right note first | False matches |
| --- | ---: | ---: |
| Before | 22 / 24 | 2 / 12 |
| Word and phrase checks | 24 / 24 | 0 / 12 |
| Action and subject checks | 24 / 24 | 0 / 12 |

| Search | Expected | Before | Word and phrase checks | Action and subject checks |
| --- | --- | --- | --- | --- |
| Which theme should my terminal use? | Terminal appearance | Terminal appearance | Terminal appearance | Terminal appearance |
| What theme does the phone use? | Phone display | Phone display | Phone display | Phone display |
| Who reads the newsletter? | Newsletter audience | Newsletter audience | Newsletter audience | Newsletter audience |
| Who are the readers of the annual report? | Annual report audience | **Annual report style** | Annual report audience | Annual report audience |
| Who helps new volunteers get started? | Volunteer onboarding | Volunteer onboarding | Volunteer onboarding | Volunteer onboarding |
| Who gets new suppliers started? | Supplier onboarding | **None** | Supplier onboarding | Supplier onboarding |
| How long are archive database snapshots kept? | Archive database retention | Archive database retention | Archive database retention | Archive database retention |
| How long should we keep audit logs? | Audit retention | Audit retention | Audit retention | Audit retention |
| Which terminal font should we use? | Terminal font | Terminal font | Terminal font | Terminal font |
| What is the conference theme? | Conference theme | Conference theme | Conference theme | Conference theme |
| What tone should the newsletter use? | Newsletter tone | Newsletter tone | Newsletter tone | Newsletter tone |
| When is the newsletter deadline? | Newsletter deadline | Newsletter deadline | Newsletter deadline | Newsletter deadline |
| What style should the annual report use? | Annual report style | Annual report style | Annual report style | Annual report style |
| Who schedules volunteer shifts? | Volunteer shifts | Volunteer shifts | Volunteer shifts | Volunteer shifts |
| How do we pay supplier invoices? | Supplier invoices | Supplier invoices | Supplier invoices | Supplier invoices |
| When do we run the archive database backup? | Archive database schedule | Archive database schedule | Archive database schedule | Archive database schedule |
| Where do we export the audit logs? | Audit export | Audit export | Audit export | Audit export |
| Where do we store wildlife snapshots? | Camera snapshots | Camera snapshots | Camera snapshots | Camera snapshots |
| Who signs off on production deployments? | Project deployment approval | Project deployment approval | Project deployment approval | Project deployment approval |
| Who approves the logos? | Project design approval | Project design approval | Project design approval | Project design approval |
| Where is the studio repo? | Studio repository | Studio repository | Studio repository | Studio repository |
| How do we install dependencies for the studio? | Studio package manager | Studio package manager | Studio package manager | Studio package manager |
| Where does the harbor ferry depart? | Harbor ferry | Harbor ferry | Harbor ferry | Harbor ferry |
| Where does the harbor bus leave from? | Harbor bus | Harbor bus | Harbor bus | Harbor bus |
| Which theme does the browser use? | None | None | None | None |
| Which terminal keyboard layout should we use? | None | None | None | None |
| Who reads the journal? | None | None | None | None |
| Who edits the newsletter? | None | **Newsletter deadline** | None | None |
| Who helps new interns get started? | None | None | None | None |
| Who handles volunteer reimbursements? | None | None | None | None |
| How long do we keep customer snapshots? | None | None | None | None |
| Where do we store satellite snapshots? | None | **Camera snapshots** | None | None |
| How long do we retain chat messages? | None | None | None | None |
| Who approves travel expenses? | None | None | None | None |
| Which train stops by the hotel? | None | None | None | None |
| When does the observatory open? | None | None | None | None |

## Similar names, partial keywords and missing actions

[Inspect the notes and scoring script](https://github.com/tmoreton/memrize/blob/268f04b9ab470915b7d895d820dd18adba7fa23c/scripts/benchmark-precision.mjs) · Input digest `5cd77c3ff8a83623772558247a0c08600c075332953047a10074afa17032388d`

| Rule change | Right note first | False matches |
| --- | ---: | ---: |
| Before | 24 / 24 | 10 / 12 |
| Word and phrase checks | 24 / 24 | 5 / 12 |
| Action and subject checks | 24 / 24 | 0 / 12 |

| Search | Expected | Before | Word and phrase checks | Action and subject checks |
| --- | --- | --- | --- | --- |
| porcel | Porcelain glazing | Porcelain glazing | Porcelain glazing | Porcelain glazing |
| stonew glaz | Stoneware glazing | Stoneware glazing | Stoneware glazing | Stoneware glazing |
| kiln insp | Kiln inspection | Kiln inspection | Kiln inspection | Kiln inspection |
| falcon cast | Falcon casting | Falcon casting | Falcon casting | Falcon casting |
| gallery membe | Gallery membership | Gallery membership | Gallery membership | Gallery membership |
| cran migr | Crane migration | Crane migration | Crane migration | Crane migration |
| wetl reco | Wetland recordings | Wetland recordings | Wetland recordings | Wetland recordings |
| pott invo | Pottery invoices | Pottery invoices | Pottery invoices | Pottery invoices |
| Who designs the costumes for Sol? | Sol costumes | Sol costumes | Sol costumes | Sol costumes |
| Who designs the costumes for Solar? | Solar costumes | Solar costumes | Solar costumes | Solar costumes |
| Where do we store Flora ledgers? | Flora ledgers | Flora ledgers | Flora ledgers | Flora ledgers |
| Where do we store Floral ledgers? | Floral ledgers | Floral ledgers | Floral ledgers | Floral ledgers |
| Where do we store the Falcon costumes? | Falcon costumes | Falcon costumes | Falcon costumes | Falcon costumes |
| Where do we store the Raven costumes? | Raven costumes | Raven costumes | Raven costumes | Raven costumes |
| Where do we save wetland recordings? | Wetland recordings | Wetland recordings | Wetland recordings | Wetland recordings |
| Where do we file apricot recipes? | Apricot recipes | Apricot recipes | Apricot recipes | Apricot recipes |
| Who glazes the porcelain bowls? | Porcelain glazing | Porcelain glazing | Porcelain glazing | Porcelain glazing |
| Who glazes the stoneware bowls? | Stoneware glazing | Stoneware glazing | Stoneware glazing | Stoneware glazing |
| Who inspects the kiln? | Kiln inspection | Kiln inspection | Kiln inspection | Kiln inspection |
| Where do we keep gallery rosters? | Gallery rosters | Gallery rosters | Gallery rosters | Gallery rosters |
| Who prints the gallery maps? | Gallery maps | Gallery maps | Gallery maps | Gallery maps |
| Who renews gallery memberships? | Gallery membership | Gallery membership | Gallery membership | Gallery membership |
| Who operates the garden press? | Garden press | Garden press | Garden press | Garden press |
| Who files the pottery invoices? | Pottery invoices | Pottery invoices | Pottery invoices | Pottery invoices |
| Where do we store the Cormorant costumes? | None | **Raven costumes** | None | None |
| Where do we save shoreline recordings? | None | **Mountain recordings** | None | None |
| Where do we file cherry recipes? | None | **Pear recipes** | **Pear recipes** | None |
| Where do we keep theater rosters? | None | **Gallery rosters** | None | None |
| Who glazes the ceramic mugs? | None | None | None | None |
| Who designs the Meadow costumes? | None | **Solar costumes** | **Solar costumes** | None |
| Who pressures the kiln? | None | **Kiln pressure** | **Kiln pressure** | None |
| Who seals the pottery? | None | **Pottery sealant** | None | None |
| Who trains the orchestra? | None | **Orchestra training** | None | None |
| Who presses the kiln? | None | None | None | None |
| Who folds the gallery maps? | None | **Gallery maps** | **Gallery maps** | None |
| Who repairs the garden press? | None | **Garden press** | **Garden press** | None |
