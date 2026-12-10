# dsh-local-llm

Plugin [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) qui **lance et utilise des modèles de langage locaux**. Pour l'instant, il se concentre sur **Qwen via llama.cpp** (`llama-server`), avec l'ambition d'accueillir d'autres moteurs locaux par la suite.

## Ce qu'il fait

- **Démarrage automatique** — lance `llama-server.exe` au boot de DSH, en mode **détaché** (le serveur survit à l'arrêt de DSH), de façon **idempotente** (si un serveur répond déjà sur le port, il ne fait rien).
- **Panneau de configuration** (GUI) — réglage du **contexte** (64 k → 1 M, puissances de 2), de la **quantification du cache KV**, de la **vision** (mmproj), de l'**alias** et des **arguments supplémentaires**, avec **redémarrage** du serveur.
- **Persistance** — la configuration est écrite dans `cordis.patch.yml` (bloc modèle), donc conservée après redémarrage et compatible avec `outils/basculer-modele.cmd`.

## Architecture

| Fichier | Rôle |
|---|---|
| `index.js` | Moitié **hôte** : superviseur du serveur + API HTTP (`/dsh-local-llm/api/*`) + sert le panneau |
| `panel.html` | GUI de configuration (page servie par l'hôte) |
| `lib/client.js` | Moitié **cliente** : bouton « 🦙 llama » qui ouvre le panneau |
| `cordis.patch.yml` | Patch de **bundle** : ligne `insert:` avec la configuration (dont le bloc modèle) |

## Montage dans DSH

Le plugin est monté comme **bundle** (il porte `dsh.bundle.patch`). Dans le `package.json` du profil :

```json
{
  "dependencies": {
    "dsh-local-llm": "link:C:/…/default-workspace/llama-cpp/dsh-plugin"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-local-llm"
      ]
    }
  }
}
```

Puis redémarrer DSH. Le serveur démarre automatiquement.

## Configuration

Le bloc modèle vit entre les marqueurs `# >>> BLOC MODELE` / `# <<< BLOC MODELE` dans `cordis.patch.yml` :

```yaml
- insert:
    - id: local-llm
      name: 'dsh-local-llm'
      config:
        checkUrl: 'http://127.0.0.1:8080/v1/models'
        checkTimeoutMs: 3000
        maxRetries: 60
        retryDelayMs: 2000
        stopOnUnload: false
        # >>> BLOC MODELE
        modelPath: 'C:\…\Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf'
        alias: 'qwen4-35b-a3b'
        ctxSize: 524288
        cacheTypeK: 'q4_0'
        cacheTypeV: 'q4_0'
        mmprojPath: 'C:\…\mmproj-F16.gguf'
        extraArgs: ['--load-mode', 'mmap', '--lazy-mode', 'on', '-ot', 'per_layer_token_embd=CPU']
        # <<< BLOC MODELE
```

| Clé | Rôle |
|---|---|
| `checkUrl` | URL interrogée pour détecter un serveur déjà en marche |
| `maxRetries` / `retryDelayMs` | Nombre de sondes et délai avant de renoncer au démarrage |
| `stopOnUnload` | `true` arrête le serveur à la fermeture de DSH (défaut `false` : détaché) |
| `panelPort` | Port du panneau de configuration (défaut `8792`) |
| `modelPath` | Chemin du GGUF (modèles scindés : pointer le `-00001-of-00002`) |
| `ctxSize` | Taille du contexte (puissance de 2, 65 536 → 1 048 576) |
| `cacheTypeK` / `cacheTypeV` | Quantification du cache KV (`q8_0`, `q4_0`, …) |
| `mmprojPath` | Projecteur multimodal (vide = texte seul) |
| `mtp` | Multi-Token Prediction : décodage spéculatif (`--spec-type draft-mtp --spec-draft-n-max 2`) |
| `extraArgs` | Arguments supplémentaires passés tels quels à `llama-server` |

Les flags statiques (`--device Vulkan0 --gpu-layers 999 --flash-attn auto --jinja --host 127.0.0.1 --port 8080 --parallel 1`) sont dans `index.js` ; ils correspondent au déploiement RX 7900 XT (Vulkan).

## GUI

Le panneau est servi sur un **serveur HTTP dédié, port fixe local `8792`** (voir `panelPort`). Le bouton client ouvre `http://127.0.0.1:8792/dsh-local-llm/panel` — un port fixe est nécessaire car l'onglet « browser » n'accepte que les URL http(s), et l'origine du renderer de bureau (`dsh-app://app`) n'en est pas une.

1. Cliquer sur le bouton **« 🦙 llama »** près du composeur.
2. Le panneau s'ouvre dans le panneau droit : état du serveur, contexte, KV, vision, alias, arguments.
3. **« Appliquer et redémarrer »** réécrit le bloc modèle et relance le serveur ; **« Redémarrer seulement »** relance sans rien changer.

## Journalisation

- `auto-start.log` — décisions du plugin (chargement, lancement, « serveur prêt après N tentatives »).
- `llama-server.log` — sortie brute de llama.cpp.

Ces deux fichiers sont exclus du dépôt (`.gitignore`).

## Contraintes respectées (plugin externe)

- Aucun import `@deepseek-ai/*` — uniquement les modules `node:*`.
- Aucun pipe sur les entrées/sorties de l'enfant — sortie redirigée vers un descripteur de fichier.
- Journal écrit avant tout require risqué ; configuration lue défensivement.
- Effet synchrone (le boot de DSH n'attend pas le chargement du modèle).

## État actuel

- **Qwen4-35B-A3B** (UD-IQ3_XXS), contexte 524 288, cache KV `q4_0`, vision activée — configuré pour une RX 7900 XT (Vulkan).
- **À venir** : généralisation à d'autres moteurs/modèles locaux.
