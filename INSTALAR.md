# Instalar git-explain

git-explain tiene dos partes:

- **`gex`**: el visor en terminal con los cambios sin confirmar y las explicaciones de Claude.
- **Plugin de Claude Code**: antes de cada `git commit` que haga Claude abre `gex` en un panel lateral y te pide aprobar o rechazar el commit.

## Requisitos

- `git`
- [`uv`](https://docs.astral.sh/uv/) (instala Python y las dependencias por ti)
- Claude Code con sesión iniciada con una **suscripción de claude.ai** (`claude auth status` debe mostrar `claude.ai`)
- Opcional: Rex o `tmux`, para que `gex` se abra solo en un panel lateral. Sin ellos, el plugin te pide ejecutar `gex <repo>` en otra terminal.

## Privacidad y consumo: léelo antes de instalar

- Para explicar los cambios, **el código modificado se envía a Claude con tu propia cuenta** y **consume los límites de tu plan**, incluso solo por mirar el diff (las explicaciones se piden solas en segundo plano). Si no hay sesión de suscripción, no se llama a Claude y el visor funciona igual.
- **Nunca se envían** archivos `.env*`, `*.pem`, `*.key`, `id_rsa*`, `*credential*`, `*secret*` y similares, ni lockfiles, archivos generados o minificados. Tampoco la documentación (`*.md`, `*.txt`) ni los catálogos de traducción: solo se muestran para leerlos. Antes de enviar se redactan claves API, tokens y llaves privadas evidentes.
- Las explicaciones se guardan en caché en `~/.cache/git-explain/`.
- Para no enviar nada de un commit concreto o apagar el aviso del plugin, usa `GIT_EXPLAIN_GATE=off` (ver más abajo).

## Instalación con un prompt

Pega esto en Claude Code:

```text
Instala git-explain desde https://github.com/xklbr/git-explain: (1) ejecuta `uv tool install git+https://github.com/xklbr/git-explain` para el comando `gex`;
(2) ejecuta `claude plugin marketplace add https://github.com/xklbr/git-explain` y `claude plugin install git-explain@git-explain`.
Luego verifica que `command -v gex` devuelva una ruta y que
`claude plugin list` muestre git-explain habilitado. Si falta `uv`, dime cómo instalarlo y no lo instales tú.
Avísame que debo reiniciar Claude Code al terminar.
```

## Instalación manual

```sh
uv tool install git+https://github.com/xklbr/git-explain  # comando `gex`
claude plugin marketplace add https://github.com/xklbr/git-explain        # registra el marketplace
claude plugin install git-explain@git-explain       # instala el plugin
```

Reinicia Claude Code. Si `gex` no se encuentra, ejecuta `uv tool update-shell` y abre una terminal nueva.

Verificación:

```sh
command -v gex          # debe mostrar una ruta
gex ~/ruta/a/un/repo    # abre el visor (q para salir)
claude plugin list          # git-explain debe aparecer habilitado
```

Una instalación local también sirve: `uv tool install /ruta/al/clon` y `claude plugin marketplace add /ruta/al/clon`.

## Cómo funciona el plugin

Cuando Claude va a ejecutar un `git commit` real y el repo tiene cambios sin confirmar, el plugin abre `gex <repo>` (en Rex si hay `REX_BLOCK`, si no en tmux, si no te lo pide) y muestra el prompt normal de permisos de Claude Code para que apruebes o rechaces. No actúa en subagentes, en sesiones no interactivas (`claude -p`), si no hay cambios, ni con `GIT_EXPLAIN_GATE=off`. Si algo falla, no hace nada y el commit sigue su curso normal.

## Actualizar

```sh
uv tool upgrade git-explain                      # gex (reemplaza el antiguo `revisar`; si no, usa `uv tool install --force git+https://github.com/xklbr/git-explain`)
claude plugin marketplace update git-explain     # trae la última versión del plugin
claude plugin update git-explain@git-explain     # reinicia Claude Code después
```

## Desactivar

- Temporal, una sesión o un comando: `GIT_EXPLAIN_GATE=off claude` (o `GIT_EXPLAIN_GATE=off git commit ...`).
- Plugin: `claude plugin disable git-explain@git-explain` (y `claude plugin enable git-explain@git-explain` para volver).

## Desinstalar

```sh
claude plugin uninstall git-explain@git-explain
claude plugin marketplace remove git-explain
uv tool uninstall git-explain
rm -rf ~/.cache/git-explain      # opcional: borra la caché de explicaciones
```
