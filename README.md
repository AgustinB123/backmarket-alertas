# Alertas de precio de Back Market por Telegram

Un vigilante gratuito que corre en la nube (GitHub Actions) **cada hora** y te avisa por Telegram de dos formas:

- 🔎 **Búsquedas por título con precio máximo**: escribís, por ejemplo, *MacBook Pro M1 Pro 16GB RAM* con tope de 600 USD y *MacBook Pro M1 Pro 16 pulgadas 32GB RAM* con tope de 800 USD. El bot busca en Back Market y te avisa de cada publicación que tenga todas esas palabras y cueste menos que el tope.
- 🔗 **Productos por link** (opcional): pegás el link de un producto y te avisa cuando llega a tu precio objetivo o baja un X % (5 % por defecto).

Tenés una **página web** (GitHub Pages) para cargar búsquedas (una por una o varias de golpe), cambiar topes, ver el más barato que coincide, el mínimo visto y una mini gráfica, y lanzar una revisión al momento.

Todo es gratis: repositorio público + GitHub Actions + GitHub Pages + bot de Telegram.

---

## Guía paso a paso (unos 15 minutos)

### 1. Crear el bot de Telegram

1. En Telegram abrí **@BotFather** y mandale `/newbot`.
2. Elegí un nombre (ej. `Alertas Back Market`) y un usuario que termine en `bot` (ej. `agus_backmarket_bot`).
3. BotFather te da un **token** como `123456789:ABC...`. Guardalo; **no lo compartas con nadie**, lo vas a cargar como secreto en GitHub.
4. Abrí el chat con tu bot nuevo y mandale cualquier mensaje (ej. `hola`). Esto es necesario para que el bot pueda escribirte.
5. Para saber tu **chat ID**, abrí en el navegador
   `https://api.telegram.org/bot<TU_TOKEN>/getUpdates`
   (reemplazando `<TU_TOKEN>`) y buscá `"chat":{"id":123456789`. Ese número es tu chat ID.
   *Alternativa:* mandale un mensaje a **@userinfobot** y te responde con tu ID.

### 2. Crear el repositorio en GitHub

1. Creá una cuenta en <https://github.com> si no tenés.
2. Entrá a <https://github.com/new>:
   - Nombre: `backmarket-alertas`
   - Visibilidad: **Public** (así Actions y Pages son gratis sin límite. Solo se ve la lista de productos; los tokens quedan secretos).
   - Marcá **Add a README file**.
   - **Create repository**.
3. Subí los archivos:
   - **Add file → Upload files** y arrastrá `monitor.py`, `products.json`, `state.json`, `requirements.txt` y la carpeta `docs` (con su `index.html`). **Commit changes**.
   - El workflow va en una carpeta oculta, así que crealo a mano: **Add file → Create new file**, en el nombre escribí `.github/workflows/monitor.yml`, pegá el contenido del archivo `monitor.yml` y **Commit changes**.

### 3. Cargar los secretos (tokens)

En el repo: **Settings → Secrets and variables → Actions → New repository secret**. Creá dos:

| Nombre | Valor |
|---|---|
| `TELEGRAM_BOT_TOKEN` | el token que te dio BotFather |
| `TELEGRAM_CHAT_ID` | tu chat ID |

### 4. Probar que Telegram funciona

1. Pestaña **Actions** → si te lo pide, tocá **I understand my workflows, enable them**.
2. Elegí **Vigilar precios** → **Run workflow** → marcá **Solo mandar un mensaje de prueba a Telegram** → **Run workflow**.
3. En un minuto te tiene que llegar "✅ ¡El bot de alertas de Back Market funciona!".

### 5. Activar la página web

1. **Settings → Pages** → en *Build and deployment*: Source **Deploy from a branch**, Branch **main**, carpeta **/docs** → **Save**.
2. En un par de minutos la página queda en `https://<tu-usuario>.github.io/backmarket-alertas/`.

### 6. Crear el token para que la web pueda editar

1. Entrá a <https://github.com/settings/personal-access-tokens/new> (token *fine-grained*).
2. Nombre: `backmarket-web`. Vencimiento: el que prefieras (hasta 1 año).
3. **Repository access → Only select repositories →** `backmarket-alertas`.
4. **Permissions → Repository permissions**:
   - **Contents: Read and write**
   - **Actions: Read and write**
5. **Generate token** y copialo.
6. Abrí tu página web, desplegá **Conexión con GitHub**, pegá el token (usuario y repo se completan solos) y tocá **Guardar y cargar**. El token queda guardado solo en ese navegador.

### 7. Cargar lo que querés vigilar

**Búsquedas (lo más cómodo):** en la web, en *Búsquedas por título y precio máximo*, escribí qué buscás y el precio máximo y tocá **Agregar**. Para cargar varias de una vez abrí *Cargar varias de una vez* y poné una por línea:

```
MacBook Pro M1 Pro 16GB RAM | 600
MacBook Pro M1 Pro 16 pulgadas 32GB RAM | 800
```

Consejos:
- Una publicación coincide si tiene **todas** las palabras. "16 pulgadas", "16\"" y "16-inch" se entienden igual; "16 de RAM" y "16GB RAM" también; "M1 Pro" no coincide con un "M1" común.
- Si se cuelan modelos que no querés, usá **Excluir** (ej. `max` para no ver "Pro Max").
- Tocá la línea de coincidencias debajo de cada búsqueda para ver qué encontró en la última revisión.

**Productos por link:** en Back Market abrí el producto, elegí **estado (Fair/Good/Excellent), capacidad y color**, y copiá el link de la barra del navegador.
2. En la web pegalo, poné un precio objetivo y tocá **Agregar**. Se guarda en el repo y se hace una revisión enseguida.
3. Desde ahí revisa sola cada hora (minuto 17 de cada hora).

---

## Cómo funciona

- `monitor.py` descarga cada página de producto imitando a un navegador Chrome (`curl_cffi`), lee el precio de los datos estructurados (JSON-LD) de la página, lo compara con tu objetivo y con la lectura anterior, y avisa por Telegram.
- No te repite la misma alerta cada hora: avisa cuando el precio entra por debajo del objetivo y otra vez si sigue bajando. Si vuelve a subir por encima del objetivo y después baja, te avisa de nuevo.
- `state.json` guarda el último precio, el mínimo y el historial; la web lo usa para la tabla y las gráficas.
- Si Back Market bloquea las consultas 3 horas seguidas, te llega un aviso por Telegram.

## Problemas comunes

- **No llega el mensaje de prueba**: revisá que le hayas escrito primero al bot y que los secretos tengan el nombre exacto.
- **Un producto muestra "posible bloqueo anti-bots"**: Back Market a veces bloquea servidores en la nube. Suele ser intermitente; si pasa siempre, avisame y probamos otra forma de leer el precio.
- **Una búsqueda dice "La búsqueda no devolvió productos legibles"**: Back Market cambió cómo arma la página de resultados. Avisame y lo ajusto.
- **"No encontré el precio en la página"**: el link puede no ser de una página de producto (`/p/...`). Usá el link de la ficha del producto, no de una búsqueda o categoría.
- **El horario se pausó**: GitHub pausa los workflows programados de repos públicos tras 60 días sin actividad. Como el bot guarda el historial en cada corrida, el repo siempre tiene actividad y no debería pasar.
