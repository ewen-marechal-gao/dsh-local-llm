# dsh-local-llm

Plugin [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) qui **lance et utilise des modèles de langage locaux**. Pour l'instant, il se concentre sur **Qwen via llama.cpp** (`llama-server`), avec l'ambition d'accueillir d'autres moteurs locaux par la suite.

## Ce qu'il fait

- **Démarrage automatique** — lance `llama-server.exe` au boot de DSH, en mode **détaché** (il survit aux rechargements du plugin mais **s'arrête à la fermeture de DSH**), de façon **idempotente** (si un serveur répond déjà sur le port, il ne fait rien).
- **Panneau de configuration** (GUI) — choix du **modèle**, réglage du **contexte** (64 k → 1 M, puissances de 2), de la **quantification du cache KV**, de la **vision** (mmproj), du **MTP** et des **arguments supplémentaires**, avec **redémarrage** du serveur.
- **Persistance et synchronisation** — la configuration **par modèle** est écrite dans `cordis.patch.yml` ; le **contexte** est synchronisé avec la config du modèle dans le profil DSH (ligne `llm-pi-ai`).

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

La configuration **par modèle** vit entre les marqueurs `# >>> BLOC MODELES` / `# <<< BLOC MODELES` dans `cordis.patch.yml` :

```yaml
- insert:
    - id: local-llm
      name: 'dsh-local-llm'
      config:
        checkUrl: 'http://127.0.0.1:8080/v1/models'
        panelPort: 8792
        # >>> BLOC MODELES
        currentModel: 'qwen4-35b-a3b'
        models:
          qwen4-35b-a3b:
            modelPath: 'C:\…\Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf'
            ctxSize: 262144
            cacheTypeK: 'q4_0'
            cacheTypeV: 'q4_0'
            mmprojPath: 'C:\…\mmproj-F16.gguf'
            mtp: false
            extraArgs: ['--load-mode', 'mmap', …]
          qwen3.6-35b-a3b:
            modelPath: 'C:\…\Qwen3.6-35B-A3B-UD-Q3_K_XL.gguf'
            ctxSize: 131072
            cacheTypeK: 'q8_0'
            cacheTypeV: 'q8_0'
            mmprojPath: ''
            mtp: false
            extraArgs: []
        # <<< BLOC MODELES
```

La **clé** de chaque entrée de `models` est l'identifiant du modèle (celui de la ligne `llm-pi-ai` du profil).

| Clé | Rôle |
|---|---|
| `checkUrl` | URL interrogée pour détecter un serveur déjà en marche |
| `maxRetries` / `retryDelayMs` | Nombre de sondes et délai avant de renoncer au démarrage |
| `stopOnUnload` | `true` arrête aussi le serveur lors d'un **rechargement** du plugin (défaut `false`) |
| `panelPort` | Port du panneau de configuration (défaut `8792`) |
| `currentModel` | Modèle servi au démarrage |
| `models.<id>.modelPath` | Chemin du GGUF (modèles scindés : pointer le `-00001-of-00002`) |
| `models.<id>.ctxSize` | Taille du contexte (puissance de 2, 65 536 → 1 048 576) |
| `models.<id>.maxTokens` | Limite de sortie par réponse (puissance de 2, 4 096 → 131 072) |
| `models.<id>.cacheTypeK/V` | Quantification du cache KV (`q8_0`, `q4_0`, …) |
| `models.<id>.mmprojPath` | Projecteur multimodal (vide = texte seul) |
| `models.<id>.mtp` | Multi-Token Prediction (décodage spéculatif) |
| `models.<id>.extraArgs` | Arguments supplémentaires passés tels quels à `llama-server` |

Les flags statiques (`--device Vulkan0 --gpu-layers 999 --flash-attn auto --jinja --host 127.0.0.1 --port 8080 --parallel 1`) sont dans `index.js` ; ils correspondent au déploiement RX 7900 XT (Vulkan).

## GUI

Le panneau est servi sur un **serveur HTTP dédié, port fixe local `8792`** (voir `panelPort`). Le bouton client ouvre `http://127.0.0.1:8792/dsh-local-llm/panel` — un port fixe est nécessaire car l'onglet « browser » n'accepte que les URL http(s), et l'origine du renderer de bureau (`dsh-app://app`) n'en est pas une.

1. Cliquer sur le bouton **« 🦙 llama »** près du composeur.
2. Le panneau s'ouvre dans le panneau droit : **sélecteur de modèle**, état du serveur, contexte, KV, vision, MTP, arguments.
3. Le **contexte** est initialisé depuis la config du modèle dans le profil (`contextWindow`) ; après un **« Appliquer et redémarrer »** réussi, il est **réécrit** dans le profil (aller-retour de synchronisation).
4. **« Appliquer et redémarrer »** réécrit la config du modèle + relance le serveur ; **« Redémarrer seulement »** relance sans rien changer.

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

- **Qwen4-35B-A3B** (UD-IQ3_XXS) et **Qwen3.6-35B-A3B** (UD-Q3_K_XL), chacun avec sa propre config serveur — RX 7900 XT (Vulkan).
- **À venir** : généralisation à d'autres moteurs/modèles locaux.
