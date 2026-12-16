# Instalar git-explain

## Instrucciones para Claude

Ejecuta estos pasos en orden, con tu herramienta de shell. Si el plugin ya está instalado, los mismos pasos lo actualizan. No edites archivos de configuración a mano.

### 1. Comprueba la versión de Claude Code

Ejecuta `claude --version`. Necesitas **2.1.336 o más nueva** (el plugin usa `$.process.open`, de la 2.1.336; probado en 2.1.350). Si es más antigua, dile a la persona que ejecute `claude update` (o actualice con el gestor de paquetes con el que lo instaló), que abra Claude Code de nuevo y que repita la frase de instalación. No sigas con los pasos siguientes.

### 2. Comprueba la sesión

Ejecuta `claude auth status`. Las explicaciones solo funcionan con una suscripción de claude.ai. Si es otro tipo de sesión, avisa a la persona de que el panel funcionará, pero sin explicaciones, y continúa.

### 3. Comprueba la pantalla completa

El panel solo se dibuja a la derecha, con clics y rueda, en el modo de pantalla completa de Claude Code (y con una terminal de al menos 110 columnas). Sin él aparece encima del cuadro de texto y el ratón no funciona.

Solo lee, no modifiques nada: mira si `CLAUDE_CODE_NO_FLICKER` vale `1` en el entorno (`echo "$CLAUDE_CODE_NO_FLICKER"`) o si el ajuste `tui` de `~/.claude/settings.json` es `fullscreen`. Si no puedes saberlo, pídele a la persona que escriba `/tui`, que muestra el renderizador activo.

Si no está activado, **dile a la persona cómo activarlo y deja que decida**: escribir `/tui fullscreen` en Claude Code (guarda el ajuste `tui` y reinicia la sesión en pantalla completa), o abrir Claude Code con `CLAUDE_CODE_NO_FLICKER=1 claude`. Con `/tui default` vuelve al modo anterior. No edites sus ajustes sin preguntar y no se lo impongas.

### 4. Instala o actualiza

Ejecuta `claude plugin list` y busca `git-explain@git-explain`.

- **No está instalado**:

  ```sh
  claude plugin marketplace add https://github.com/xklbr/git-explain
  claude plugin install git-explain@git-explain
  ```

- **Ya está instalado** (por ejemplo la versión 0.1.1):

  ```sh
  claude plugin marketplace update git-explain
  claude plugin update git-explain@git-explain
  ```

  Si `marketplace update` dice que no existe el marketplace, usa los comandos de «No está instalado».

### 5. Verifica

`claude plugin list` debe mostrar `git-explain@git-explain` con `Version: 1.0.0` y `Status: enabled`. Si algo falla, muestra el error a la persona y no lo ocultes.

### 6. Si tenía la versión anterior

Busca restos de la versión 0.1.1: `command -v gex` y la carpeta `~/.cache/git-explain`. Si existen, **dile a la persona qué encontraste y pregunta antes de borrar nada**. Con su permiso, los comandos están en [Si tenías la versión anterior](#si-tenías-la-versión-anterior).

### 7. Dile a la persona qué hacer ahora

- Que reinicie Claude Code (tras una actualización, `claude plugin update` responde «Restart to apply changes»; tras una instalación, `claude plugin install` indica que el plugin se aplica al iniciar la próxima sesión o con `/reload-plugins`). Así aparece el comando `/gex`.
- Que escriba `/gex` para abrir el panel.
- Que, para explicar, el código cambiado se envía a Claude con su propia cuenta y consume su plan (ver [README](README.md#privacidad-y-consumo)).

Si Claude Code muestra algún aviso de confianza o de permisos del plugin, que lo lea y decida: no lo aceptes por la persona.

## Instalación manual

```sh
claude plugin marketplace add https://github.com/xklbr/git-explain
claude plugin install git-explain@git-explain
```

Dentro de Claude Code también sirve `/plugin install git-explain --marketplace xklbr/git-explain`.

Después reinicia Claude Code (o ejecuta `/reload-plugins`) y escribe `/gex`. Para que el panel se vea a la derecha, usa el modo de pantalla completa (`/tui fullscreen`) en una terminal de al menos 110 columnas.

## Actualizar

```sh
claude plugin marketplace update git-explain
claude plugin update git-explain@git-explain
```

Reinicia Claude Code para aplicar la actualización.

## Desactivar

```sh
claude plugin disable git-explain@git-explain
claude plugin enable git-explain@git-explain
```

## Desinstalar

```sh
claude plugin uninstall git-explain@git-explain
claude plugin marketplace remove git-explain
```

## Si tenías la versión anterior

La versión 0.1.1 era un programa de terminal aparte (`gex`) y dejaba una caché de explicaciones. Ya no se usan. Para quitarlos:

```sh
uv tool uninstall git-explain
rm -rf ~/.cache/git-explain
```

Después actualiza el plugin con los pasos de [Actualizar](#actualizar).
