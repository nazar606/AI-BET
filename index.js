
import express from "express";
import crypto from "node:crypto";
import OpenAI from "openai";
import { Bot } from "grammy";

const token = process.env.BOT_TOKEN;
const publicUrl = process.env.RENDER_EXTERNAL_URL;
const openaiKey = process.env.OPENAI_API_KEY;
// A stable fallback prevents different Render instances/restarts from
// validating Telegram requests with different random secrets.
const webhookSecret =
  process.env.WEBHOOK_SECRET ||
  crypto.createHash("sha256").update(token || "AI-BET").digest("hex").slice(0, 32);

const webhookUrl = publicUrl
  ? `${publicUrl.replace(/\/+$/, "")}/telegram-webhook`
  : "";
const port = process.env.PORT || 3000;

if (!token || !publicUrl) {
  console.error("Missing BOT_TOKEN or RENDER_EXTERNAL_URL");
  process.exit(1);
}

const bot = new Bot(token);
await bot.init();

const openai = openaiKey
  ? new OpenAI({ apiKey: openaiKey })
  : null;

const app = express();

app.use(express.json());
app.use(express.static("public"));

// ==================================
// СПОРТИВНЫЕ СОБЫТИЯ
// ==================================

// Кэш защищает бесплатный SportsDB API от повторных запросов.
const sportsCache = new Map();
const sportsRequests = new Map();
const SPORTS_CACHE_TTL = 10 * 60 * 1000;
const SPORTS_STALE_TTL = 6 * 60 * 60 * 1000;

async function getSportsEvents() {
  const date = new Date().toISOString().slice(0, 10);
  const cached = sportsCache.get(date);
  const now = Date.now();

  if (cached && now - cached.savedAt < SPORTS_CACHE_TTL) {
    return cached.events;
  }

  // Несколько одновременных запросов используют один вызов API.
  if (sportsRequests.has(date)) {
    return sportsRequests.get(date);
  }

  const request = (async () => {
    const url =
      `https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=${date}`;

    try {
      let response;
      for (let attempt = 0; attempt < 2; attempt++) {
        response = await fetch(url, {
          headers: { "Accept": "application/json" },
          signal: AbortSignal.timeout(10000)
        });

        if (response.status !== 429 || attempt === 1) break;

        const retryAfter = Number(response.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfter)
          ? Math.min(Math.max(retryAfter * 1000, 1000), 5000)
          : 2000;
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }

      if (!response.ok) {
        throw new Error("Sports API unavailable: " + response.status);
      }

      const data = await response.json();
      const events = Array.isArray(data.events) ? data.events : [];

      sportsCache.set(date, { events, savedAt: Date.now() });
      return events;
    } catch (error) {
      // При временном лимите API показываем последний успешный список,
      // а не ломаем весь экран матчей.
      if (cached && now - cached.savedAt < SPORTS_STALE_TTL) {
        console.warn("Sports API unavailable; using cached events:", error.message);
        return cached.events;
      }
      throw error;
    } finally {
      sportsRequests.delete(date);
    }
  })();

  sportsRequests.set(date, request);
  return request;
}

// ==================================
// API МАТЧЕЙ
// ==================================

app.get("/api/matches", async (req, res) => {
  try {
    const events = await getSportsEvents();
    res.json(events);
  } catch (error) {
    console.error("Ошибка матчей:", error);
    res.status(500).json({ error: error.message });
  }
});

// ==================================
// AI АНАЛИЗ
// ==================================

app.post("/api/analyze", async (req, res) => {
  try {
    if (!openai) {
      return res.status(503).json({
        error: "OpenAI API не подключён или нет средств на балансе."
      });
    }

    const { match, sport, league } = req.body;

    if (!match) {
      return res.status(400).json({
        error: "Не указан матч."
      });
    }

    const completion = await openai.chat.completions.create({
      model: "gpt-5",
      messages: [
        {
          role: "system",
          content:
            "Ты спортивный аналитик. Оцени вероятности исходов " +
            "матча в процентах. Не выдумывай точные статистические " +
            "данные. Если информации недостаточно, сообщи об этом. " +
            "Вероятности должны в сумме составлять 100%."
        },
        {
          role: "user",
          content:
            `Оцени вероятности матча: ${match}. ` +
            `Вид спорта: ${sport || "не указан"}. ` +
            `Лига: ${league || "не указана"}.`
        }
      ]
    });

    res.json({
      probabilities: completion.choices[0].message.content
    });

  } catch (error) {
    console.error("Ошибка AI-анализа:", error);

    res.status(500).json({
      error: "Не удалось выполнить анализ."
    });
  }
});

// ==================================
// КОМАНДА ПОЛУЧЕНИЯ TELEGRAM ID
// ==================================

bot.command("id", async (ctx) => {
  await ctx.reply(
    `🆔 Твой Telegram ID: ${ctx.from.id}`
  );
});

// ==================================
// КОМАНДА START
// ==================================

bot.command("start", async (ctx) => {
  await ctx.reply(
    "🤖 Добро пожаловать в AI BET!\n\n" +
    "Нажми кнопку ниже, чтобы открыть приложение:",
    {
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "⚡ ОТКРЫТЬ AI BET",
              web_app: {
                url: publicUrl
              }
            }
          ]
        ]
      }
    }
  );
});

// ==================================
// СПОРТИВНЫЕ ПРОГНОЗЫ В TELEGRAM
// ==================================

bot.callbackQuery("predictions", async (ctx) => {
  await ctx.answerCallbackQuery();

  try {
    const events = await getSportsEvents();

    if (!events.length) {
      return ctx.reply(
        "На сегодня спортивных событий не найдено."
      );
    }

    const list = events.slice(0, 15).map((event, index) => {
      return (
        `${index + 1}. ${event.strEvent || "Матч"}\n` +
        `🏆 ${event.strLeague || event.strSport || "Спорт"}\n` +
        `📅 ${event.dateEvent || "Дата неизвестна"}\n` +
        `🕒 ${event.strTime || "Время неизвестно"}`
      );
    });

    await ctx.reply(
      "⚽ СПОРТИВНЫЕ СОБЫТИЯ\n\n" +
      list.join("\n\n") +
      "\n\nЭто список событий, а не гарантированные прогнозы."
    );

  } catch (error) {
    console.error("Sports API error:", error);

    await ctx.reply(
      "Не удалось загрузить события. Попробуй позже."
    );
  }
});

// ==================================
// AI АНАЛИЗ В TELEGRAM
// ==================================

bot.callbackQuery("analysis", async (ctx) => {
  await ctx.answerCallbackQuery();

  if (!openai) {
    return ctx.reply(
      "AI API не подключён. Проверь OPENAI_API_KEY в Render."
    );
  }

  try {
    const events = await getSportsEvents();

    if (!events.length) {
      return ctx.reply(
        "Сегодня нет событий для анализа."
      );
    }

    const matches = events.slice(0, 10).map((event) => ({
      match: event.strEvent,
      league: event.strLeague,
      sport: event.strSport,
      date: event.dateEvent,
      time: event.strTime
    }));

    const response = await openai.responses.create({
      model: "gpt-5",

      instructions:
        "Ты спортивный аналитик AI BET. Анализируй только " +
        "переданные данные. Не выдумывай статистику, травмы, " +
        "форму команд и вероятности. Объясняй, каких данных " +
        "не хватает. Не обещай выигрыш.",

      input:
        "Проанализируй спортивные события:\n" +
        JSON.stringify(matches, null, 2) +
        "\nВыдели интересные матчи и объясни, каких данных " +
        "не хватает для полноценного анализа."
    });

    await ctx.reply(
      "🤖 AI BET — АНАЛИЗ\n\n" +
      (response.output_text || "AI не вернул текст анализа.")
    );

  } catch (error) {
    console.error("AI analysis error:", error);

    await ctx.reply(
      "Не удалось выполнить AI-анализ. Проверь API-ключ, " +
      "доступ к модели и баланс OpenAI API."
    );
  }
});

// ==================================
// ИСТОРИЯ
// ==================================

bot.callbackQuery("history", async (ctx) => {
  await ctx.answerCallbackQuery();

  await ctx.reply(
    "📜 История прогнозов пока пуста."
  );
});

// ==================================
// ПРОФИЛЬ
// ==================================

bot.callbackQuery("profile", async (ctx) => {
  await ctx.answerCallbackQuery();

  const name = [
    ctx.from.first_name,
    ctx.from.last_name
  ].filter(Boolean).join(" ");

  await ctx.reply(
    `👤 ПРОФИЛЬ\n\n` +
    `Имя: ${name || "Пользователь"}\n` +
    `Telegram ID: ${ctx.from.id}`
  );
});

// ==================================
// ОБРАБОТКА ОШИБОК БОТА
// ==================================

bot.catch((error) => {
  console.error("Telegram bot error:", error);
});

// ==================================
// ГЛАВНАЯ СТРАНИЦА
// ==================================

app.get("/", (req, res) => {
  res.sendFile("index.html", {
    root: "public"
  });
});

// ==================================
// ПРОВЕРКА СЕРВЕРА
// ==================================

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    app: "AI BET"
  });
});

// ==================================
// TELEGRAM WEBHOOK
// ==================================

app.post("/telegram-webhook", async (req, res) => {
  const update = req.body || {};
  const updateId = update.update_id ?? "unknown";
  const updateType = update.message?.text
    ? `message: ${update.message.text.slice(0, 80)}`
    : update.callback_query
      ? "callback_query"
      : "other update";

  console.log(`Telegram webhook received update ${updateId} (${updateType})`);

  const receivedSecret = req.get(
    "X-Telegram-Bot-Api-Secret-Token"
  );

  if (receivedSecret !== webhookSecret) {
    console.error("Telegram webhook rejected: secret token mismatch.");
    return res.sendStatus(403);
  }

  try {
    await bot.handleUpdate(update);
    console.log(`Telegram update ${updateId} processed successfully.`);
    res.sendStatus(200);

  } catch (error) {
    console.error("Telegram update error:", error);
    res.sendStatus(500);
  }
});

// ==================================
// ЗАПУСК СЕРВЕРА
// ==================================

async function start() {
  try {
    app.listen(port, "0.0.0.0", async () => {
      console.log(
        `AI BET server listening on port ${port}`
      );

      try {
        await bot.api.setWebhook(
          webhookUrl,
          {
            secret_token: webhookSecret,
            drop_pending_updates: false
          }
        );

        console.log("Telegram webhook configured:", webhookUrl);

        const webhookInfo = await bot.api.getWebhookInfo();
        console.log("Telegram webhook status:", JSON.stringify({
          url: webhookInfo.url,
          pending_update_count: webhookInfo.pending_update_count,
          last_error_date: webhookInfo.last_error_date,
          last_error_message: webhookInfo.last_error_message
        }));

      } catch (error) {
        console.error(
          "Could not configure Telegram webhook:",
          error
        );

        process.exit(1);
      }
    });

  } catch (error) {
    console.error("Server startup error:", error);
    process.exit(1);
  }
}

start();
