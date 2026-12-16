# git-explain

Un panel al lado del chat de Claude Code con los cambios sin confirmar de tus repos y una explicación de cada uno. Es un plugin nativo de Claude Code (un «mod»): no instalas nada más.

## Instalación

Pega esta línea en Claude Code y él instala todo:

```text
sigue las instrucciones https://github.com/xklbr/git-explain
```

No tienes que editar archivos de configuración. Los pasos manuales y cómo actualizar o desinstalar están en [INSTALAR.md](INSTALAR.md).

Requiere Claude Code 2.1.336 o más nuevo (probado en 2.1.350) y una suscripción de claude.ai.

También necesitas el modo de pantalla completa de Claude Code (`/tui fullscreen`) y una terminal de al menos 110 columnas: sin él, el panel se dibuja encima del cuadro de texto, en vez de a la derecha, y los clics y la rueda del ratón no funcionan.

Alternativa dentro de Claude Code: `/plugin install git-explain --marketplace xklbr/git-explain`.

## Cómo se usa

Solo el comando `/gex` abre el panel, a la derecha.

- **Qué muestra**: los repos y worktrees que esta sesión cambió (también los que cambiaron sus workers) y todos los cambios sin confirmar de cada uno. Si no hay ninguno, te pregunta qué carpeta abrir.
- **Se mantiene al día**: los cambios nuevos aparecen solos y los que confirmas con un commit desaparecen.
- **Ampliar**: el botón «⛶ Ampliar» hace el panel de pantalla completa; «⛶ Reducir» lo devuelve.
- **Tema**: `/gex base` (el predeterminado), `/gex onedark` (inspirado en One Dark Pro) o `/gex dracula` (la paleta oficial de Dracula). También puedes cambiarlo con el interruptor «Tema» de la barra de estado, que pasa de base a onedark, a dracula y vuelve a base. Se recuerda tu elección.

## Explicaciones

Cada grupo de cambios tiene dos apartados: «Qué hace» y «Por qué». Se piden así:

- `/gex` pide una sola vez las que faltan.
- El botón «Explicar todo (N)» (o la tecla `e` con el foco en el panel) las pide todas.
- Un clic en un grupo (marcado con ✦) pide solo ese.

Mientras llegan ves el progreso y un botón «Detener». Las explicaciones llegan cerradas y las abres con un clic; si pediste solo una, se abre sola. Los imports, el formato, los catálogos de traducción y los `.md` y `.txt` solo se muestran, no se explican.

### Privacidad y consumo

- **No se muestran** los archivos ignorados por git.
- **Se muestran pero nunca se envían a Claude** los archivos sensibles (`.env`, llaves, credenciales), los lockfiles y los archivos generados. En lo que sí se envía, las claves evidentes se ocultan antes.
- Se usa solo tu suscripción de Claude, con una consulta aparte al modelo Sonnet. Si se detecta uso extra, se detiene.
- Medido: 50 grupos cuestan el equivalente a unos 0,15 USD de uso de tu plan.
- El uso extra solo se puede detectar cuando Claude lo informa en su respuesta; si no lo informa, git-explain no puede saberlo.

## Aprobar commits

Antes de cada `git commit` de tu sesión interactiva, el panel se abre y te pregunta **Aprobar** o **Rechazar**. Los commits de los workers y los de `claude -p` no se detienen.

## Instrucciones para Claude

Si la persona te pidió seguir estas instrucciones, sigue [INSTALAR.md](INSTALAR.md) paso a paso. Es seguro repetirlo si ya está instalado. No edites archivos de configuración a mano: usa solo los comandos `claude plugin ...` de ese archivo.

## Licencia

[MIT](LICENSE)
