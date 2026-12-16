# git-explain

Terminal para ver en un solo scroll todos los cambios sin confirmar de varios repos git y pedirle a Claude que explique cada línea cambiada. Está pensada para reemplazar la vista de cambios de VS Code.

## Cómo se ve

![Vista de gex con tres repos en la barra lateral y los cambios de un archivo, con un icono en cada línea añadida](docs/vista.png)

Todos los repos con cambios en un solo scroll, con un icono en cada línea que ya tiene explicación.

![Vista de gex con la explicación de una línea abierta, con los apartados «Qué hace» y «Por qué»](docs/explicacion.png)

Al abrir una línea ves qué hace el cambio y por qué. Las imágenes son del diseño; en la terminal la distribución es la misma, con detalles visuales distintos.

Cuando Claude va a hacer un commit:

1. Se abre `gex` al lado.
2. Revisas y cierras con `q`.
3. Apruebas o rechazas el commit.

## Instalación

Pega esta línea en Claude Code y él instala todo:

```text
sigue las instrucciones https://github.com/xklbr/git-explain
```

No hace falta instalar ni configurar nada más, ni editar archivos de configuración. Para la instalación manual, desactivar o desinstalar, mira [INSTALAR.md](INSTALAR.md).

### Instrucciones para Claude

Si la persona te pidió seguir estas instrucciones, haz esto en orden. Es seguro repetirlo si ya está instalado.

1. Comprueba `git`, `uv` y `claude auth status` (debe decir `claude.ai`). Si falta `uv`, explica cómo instalarlo (`brew install uv` o https://docs.astral.sh/uv/) y pregunta antes de instalarlo. Si la sesión no es de claude.ai, avisa que las explicaciones no funcionarán y continúa.
2. Ejecuta `uv tool install --force git+https://github.com/xklbr/git-explain`
3. Ejecuta `claude plugin marketplace add https://github.com/xklbr/git-explain` y luego `claude plugin install git-explain@git-explain`. Si ya estaba instalado, ejecuta `claude plugin marketplace update git-explain` y `claude plugin update git-explain@git-explain`.
4. Verifica: `command -v gex` debe devolver una ruta (si no, ejecuta `uv tool update-shell` y pide abrir una terminal nueva) y `claude plugin list` debe mostrar git-explain habilitado.
5. Dile a la persona:
   - Que reinicie Claude Code.
   - Que `gex <carpeta>` se ejecuta en una terminal normal, no en el chat.
   - Que el panel se abre solo antes de que Claude haga un commit.
   - Que el código revisado se envía a Claude con su propia cuenta y consume los límites de su plan.
   - Que `GIT_EXPLAIN_GATE=off claude` lo desactiva.

   No ejecutes `gex` desde Claude: es interactivo.

## Uso

```sh
gex [DIR]      # DIR por defecto: el directorio actual
```

- Si `DIR` está dentro de un repo, muestra ese repo. Si no, busca repos hasta 3 niveles por debajo (ignora `node_modules`; `.git` puede ser un archivo, como en los worktrees).
- Solo aparecen repos con cambios: `git diff HEAD` (staged + unstaged) más archivos sin seguimiento.
- Es **solo lectura** sobre tus repos: únicamente comandos git de lectura, con `GIT_OPTIONAL_LOCKS=0`.
- Archivos binarios o enormes (más de 2000 líneas cambiadas o más de 1 MB) muestran una línea de aviso en lugar del contenido.
- Las líneas largas **se desplazan en horizontal** (Shift + rueda, o la barra inferior); la canaleta con números queda fija.

## Teclas y mouse

| Acción | Cómo |
|---|---|
| Desplazar el diff | Rueda del mouse (pasa de un archivo y de un repo al siguiente) |
| Mover el cursor de línea | `↑` `↓` (salta entre líneas cambiadas) |
| Mostrar u ocultar la explicación de una línea | `Enter`, o clic en su icono o en su cuadro. Abrir una línea que falló la reintenta; cerrarla nunca reintenta |
| Archivo siguiente / anterior | `Tab` / `Shift+Tab` |
| Mostrar todo el archivo actual | `a` o botón «Mostrar todo» (pide lo que falte) |
| Ocultar todo en el archivo actual | `o` o botón «Ocultar todo» (cierra las cajas; la precarga sigue) |
| Pausar o reanudar el modo automático | `p` (la barra de estado dice «auto» o «auto en pausa (motivo)») |
| Ir a un archivo | Clic en él en la barra lateral |
| Plegar o desplegar un repo | Clic en su nombre en la barra lateral (los repos plegados se omiten en el scroll) |
| Recargar git | `r` (conserva la posición y las explicaciones de contenido que no cambió; reintenta los fallos y reanuda el modo automático) |
| Salir | `q` |

La cabecera fija muestra el repo, la rama y el archivo que está arriba del visor, con el contador «N de M listas» (explicaciones ya listas, estén abiertas o cerradas). La barra lateral resalta el archivo actual y se desplaza sola para mantenerlo visible.

## Explicaciones con Claude

- **Precarga en segundo plano, cajas cerradas**: las explicaciones se piden solas, pero no se ven hasta que tú las abres con el icono de cada línea. Cuando el scroll reposa unos 400 ms se piden las unidades (un hunk, o trozos de ~80 líneas) que están en pantalla, de arriba abajo, y 3 más adelante; nunca todo el árbol. Si haces scroll rápido no se pide nada intermedio. **Esto consume los límites de tu plan de Claude solo por mirar.** Máximo 2 procesos `claude` a la vez; lo que ya está en la caché de disco no lanza procesos. Si la precarga llega mientras miras, ninguna fila se mueve (solo cambia el icono); abrir una línea pendiente muestra «Explicando…» y se rellena sola.
- **Se explica el cambio, no la eliminación**: solo las líneas añadidas llevan icono; una línea eliminada dentro de un bloque con líneas añadidas no tiene icono. Un bloque que solo elimina código tiene un único icono en su primera línea, que explica por qué se quitó. Claude recibe el diff completo como contexto.
- Iconos (una celda, a la izquierda del número): `·` sin pedir, `…` en curso, `✦` lista (invertido si está abierta), `!` falló o faltó.
- Los fallos no se reintentan solos. La precarga se pausa si no hay sesión de suscripción, si se detecta crédito extra o tras 2 fallos seguidos, y la barra de estado indica el motivo; un reintento manual exitoso o `r` la reanudan, y `p` la pausa o reanuda a mano (abrir una línea siempre la pide, aun en pausa). Si Claude no devuelve alguna línea se pide una vez más y, si sigue faltando, la caja lo dice y no se guarda en la caché.
- Los archivos que no se envían a Claude (ver Privacidad) tienen una fila de aviso bajo el nombre con el motivo; no tienen icono, cajas ni llamadas.
- **Líneas sin contenido**: las líneas sin letra, dígito ni guion bajo (vacías, llaves, puntuación) no se explican ni llevan icono; si un bloque cambiado no tiene ninguna línea con contenido, no hay llamada. Siguen yendo a Claude como contexto del diff.
- **Documentación** (`*.md`, `*.markdown`, `*.txt`) solo se muestra para leerla, igual que los catálogos; `requirements*.txt`, `constraints*.txt` y `CMakeLists.txt` son configuración y sí se explican (`.mdx` también).
- **Catálogos de traducción** (`*.po`, `*.arb`, `*.strings`, `*.xliff`… y JSON/YAML en carpetas `locales`, `lang`… o `i18n`/`l10n`/`messages` con nombre de idioma) solo se muestran para leerlos; el código, la configuración y las listas de i18n sí se explican.
- Cada línea muestra «Qué hace» y «Por qué». Si el motivo viene de una sesión de Claude Code que editó ese archivo (`~/.claude/projects`, últimos 30 días), dice «Por qué»; si no hay esa evidencia, dice «Por qué (deducido)».
- **Facturación**: se usa tu suscripción. Al proceso hijo se le quitan `ANTHROPIC_*` y `CLAUDE_CODE_USE_*`, y antes de la primera llamada se exige que `claude auth status` devuelva `authMethod: claude.ai` y `apiProvider: firstParty`; si no, no se llama y la caja explica por qué. Si Claude informa que se está usando crédito extra (`isUsingOverage`), se detienen todas las llamadas de la sesión. El visor funciona igual sin Claude.
- **Privacidad**: nunca se envían archivos `.env*`, `*.pem`, `*.key`, `id_rsa*`, `*credential*`, `*secret*` y similares, ni lockfiles, generados o minificados (se ve el diff, pero la caja dice por qué no se explica). Antes de enviar se redactan claves API, tokens y llaves privadas evidentes.
- Caché en `~/.cache/git-explain/` (directorio 0700, archivos 0600).
- Si una llamada falla o tarda más de 120 s, la caja lo indica. Al salir se terminan los procesos hijos.

## Pruebas

```sh
uv run --script test_git_explain.py
```

Usan repos git temporales y un `claude` falso en el `PATH` (el real se quita del `PATH` y la prueba falla si pudiera usarse); no llaman a Claude de verdad.

## Licencia

[MIT](LICENSE)
