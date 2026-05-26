import type {
  ApiMethods,
  Opts,
  Update,
} from "https://deno.land/x/grammy_types@v3.22.1/mod.ts";
import * as Sentry from "npm:@sentry/deno@10.5.0";
import {
  login,
  type LoginResponse,
  search,
  verifyOtp,
} from "npm:truecallerjs@2.2.0";

const SENTRY_DSN = Deno.env.get("SENTRY_DSN");
const TG_WEBHOOK_SECRET = Deno.env.get("TG_WEBHOOK_SECRET");

if (SENTRY_DSN) {
  Sentry.init({ dsn: SENTRY_DSN, normalizeDepth: 32 });
}

type BotParams<METHOD extends keyof ApiMethods<unknown>> =
  & Opts<unknown>[METHOD]
  & { method: METHOD };

type BotCommand =
  | "/start"
  | "/login"
  | "/installation_id"
  | "/logout"
  | "/stop"
  | "/info"
  | "/search";

/**
 * Receives webhook requests from Telegram.
 *
 * Must return a successful response, otherwise Telegram will periodically retry
 * the same message until it receives one. Later messages will be queued and
 * replayed after the successful response is received.
 */
Deno.serve(
  {
    // deno-lint-ignore no-explicit-any
    onError(error: any): Response {
      reportErrorToSentry(error);
      return new Response(null, { status: 200 });
    },
  },
  async (request: Request) => {
    if (
      TG_WEBHOOK_SECRET &&
      request.headers.get("x-telegram-bot-api-secret-token") !==
        TG_WEBHOOK_SECRET
    ) {
      return new Response(null, { status: 401 });
    }

    if (request.method !== "POST") return new Response(null, { status: 404 });

    let errorChatId: number | undefined;

    try {
      const { message, my_chat_member }: Update =
        (await request.json().catch(console.error)) ?? {};

      // "Delete & Block" command
      if (my_chat_member?.new_chat_member.status === "kicked") {
        const chatIdKey: [string, number] = ["users", my_chat_member.chat.id];

        const kv: Deno.Kv = await Deno.openKv();
        await kv.delete(chatIdKey);

        reportEvent("/stop");

        return new Response();
      }

      if (!message?.text) return new Response();

      const chatId: number = message.chat.id;
      errorChatId = chatId;

      sendTypingIndicator(chatId);

      const kv: Deno.Kv = await Deno.openKv();

      const chatIdKey: [string, number] = ["users", chatId];

      type KvValue =
        | { status: "awaiting_phone_no" }
        | {
          status: "awaiting_otp";
          phoneNumber: string;
          loginResponse: LoginResponse;
        }
        | { status: "awaiting_installation_id" }
        | {
          status: "awaiting_country_code";
          installationId: string;
        }
        | {
          status: "logged_in";
          installationId: string;
          countryCode: string;
        }
        | { status: "logged_out" };

      const kvEntry = await kv.get<KvValue>(chatIdKey);
      const kvValue: KvValue = kvEntry.value ?? { status: "logged_out" };

      if ((message.text as BotCommand) === "/start") {
        if (kvValue.status === "logged_out") reportEvent("/start");

        return sendTgMessage(
          chatId,
          "You need to /login to Truecaller with your existing non-EU account to use the bot.\nOnly you will be using your own account to search the numbers.",
        );
      }

      if ((message.text as BotCommand) === "/info") {
        let status: string;
        let installationId: string | undefined;

        if (kvValue.status === "logged_in") {
          status = "Logged in";
          installationId = kvValue.installationId;
        } else {
          status = "Logged out";
        }

        status = `*Status:* ${status}`;

        installationId = installationId
          ? `\n[Installation ID:](https://github.com/sumithemmadi/truecallerjs#simple-example) \`${installationId}\``
          : "";

        const about =
          "[Source Code](https://github.com/ni554n/truecallerjs_bot) *\\|* [anissan\\.com](https://anissan.com)";

        return sendTgMessage(
          chatId,
          `${status}${installationId}\n\n${about}`,
          true,
        );
      }

      //#region Command: /login

      if ((message.text as BotCommand) === "/login") {
        if (kvValue.status === "logged_in") {
          return sendTgMessage(
            chatId,
            "You are already logged in. /logout first and then try /login again.",
          );
        }

        await kv.set(
          chatIdKey,
          {
            status: "awaiting_phone_no",
          } satisfies KvValue,
        );

        return sendTgMessage(
          chatId,
          "Enter your (non-EU) Truecaller account phone number in international (+19...) format:",
        );
      }

      if (
        kvValue.status === "awaiting_phone_no" &&
        !message.text.startsWith("/")
      ) {
        const phoneNumber = message.text;

        if (!phoneNumber?.startsWith("+")) {
          return sendTgMessage(
            chatId,
            "Phone number should be in international format like +91...",
          );
        }

        const responseBody = await login(phoneNumber);

        if (responseBody.status === 6 || responseBody.status === 5) {
          return sendTgMessage(
            chatId,
            "You have exceeded the limit of verification attempts.\nPlease try again after some time (up to 24h).",
          );
        }

        if (
          !(
            responseBody.status === 1 ||
            responseBody.status === 9 ||
            responseBody.message === "Sent"
          )
        ) {
          return sendTgMessage(chatId, responseBody.message);
        }

        // Atomic: another concurrent message could have moved the FSM during
        // the await on login() above. Reject the write on conflict.
        const commit = await kv.atomic()
          .check({ key: chatIdKey, versionstamp: kvEntry.versionstamp })
          .set(
            chatIdKey,
            {
              status: "awaiting_otp",
              phoneNumber,
              loginResponse: responseBody,
            } satisfies KvValue,
          )
          .commit();

        if (!commit.ok) {
          return sendTgMessage(
            chatId,
            "Your session changed in the meantime. Please /login again.",
          );
        }

        return sendTgMessage(chatId, "Enter the OTP from SMS or WhatsApp:");
      }

      if (kvValue.status === "awaiting_otp" && !message.text.startsWith("/")) {
        const otp = message.text;

        const otpResponse = (await verifyOtp(
          kvValue.phoneNumber,
          kvValue.loginResponse,
          otp,
        )) as Record<string, unknown>;

        if (otpResponse.suspended) {
          return sendTgMessage(
            chatId,
            "Your account has been suspended by Truecaller.\nTry to /login with another number.",
          );
        }

        if (otpResponse.status === 11) {
          return sendTgMessage(chatId, "Invalid OTP");
        }

        if (otpResponse.status === 7) {
          return sendTgMessage(chatId, "Retries limit exceeded");
        }

        if (!otpResponse.installationId) {
          return sendTgMessage(
            chatId,
            (otpResponse.message as string) || "Unknown error. Try again.",
          );
        }

        // Atomic: another concurrent message could have moved the FSM during
        // the await on verifyOtp() above. Reject the write on conflict.
        const commit = await kv.atomic()
          .check({ key: chatIdKey, versionstamp: kvEntry.versionstamp })
          .set(
            chatIdKey,
            {
              status: "logged_in",
              installationId: otpResponse.installationId as string,
              countryCode: kvValue.loginResponse.parsedCountryCode,
            } satisfies KvValue,
          )
          .commit();

        if (!commit.ok) {
          return sendTgMessage(
            chatId,
            "Your session changed in the meantime. Please /login again.",
          );
        }

        reportEvent("/login");

        return sendTgMessage(
          chatId,
          "Successfully logged in to Truecaller.\nYou can now search any number.",
        );
      }

      //#endregion /login

      //#region Command: /installation_id

      if ((message.text as BotCommand) === "/installation_id") {
        if (kvValue.status === "logged_in") {
          return sendTgMessage(
            chatId,
            "You are already logged in.\n/logout first and then try again.",
          );
        }

        await kv.set(
          chatIdKey,
          {
            status: "awaiting_installation_id",
          } satisfies KvValue,
        );

        return sendTgMessage(
          chatId,
          "_installation\\_id_ is the final auth token generated after a successful truecaller login\\.\n\nIf you know how to retrieve it from an already logged in device, you can directly set it here without going through the login process again\\.\n\nEnter the installation ID:",
          true,
        );
      }

      if (
        kvValue.status === "awaiting_installation_id" &&
        !message.text.startsWith("/")
      ) {
        const installationId = message.text;

        await kv.set(
          chatIdKey,
          {
            status: "awaiting_country_code",
            installationId,
          } satisfies KvValue,
        );

        reportEvent("/installation_id");

        return sendTgMessage(
          chatId,
          "Enter your phone number's 2\\-letter [ISO country code](https://en.wikipedia.org/wiki/List_of_ISO_3166_country_codes):",
          true,
        );
      }

      if (
        kvValue.status === "awaiting_country_code" &&
        !message.text.startsWith("/")
      ) {
        const countryCode = message.text;
        if (countryCode.length !== 2) {
          return sendTgMessage(
            chatId,
            "Invalid country code. It should be a 2-letter ISO code like 'IN' for India, 'US' for the USA, etc.",
          );
        }

        await kv.set(
          chatIdKey,
          {
            status: "logged_in",
            installationId: kvValue.installationId,
            countryCode,
          } satisfies KvValue,
        );

        return sendTgMessage(
          chatId,
          "Successfully logged in to Truecaller.\nYou can now search any number.",
        );
      }

      //#endregion /installation_id

      if ((message.text as BotCommand) === "/logout") {
        await kv.delete(chatIdKey);

        reportEvent("/logout");

        return sendTgMessage(chatId, "You've been logged out");
      }

      if (kvValue.status !== "logged_in") {
        return sendTgMessage(
          chatId,
          "Please /login first before searching for a number",
        );
      }

      const searchData = {
        number: message.text,
        countryCode: kvValue.countryCode,
        // deno-lint-ignore no-control-regex
        installationId: kvValue.installationId.replace(/[\x00-\x1F\x7F]/g, "")
          .trim(),
      };

      const searchResult = await search(searchData);

      // TruecallerJS wraps the Axios error instead of throwing it:
      // https://github.com/sumithemmadi/truecallerjs/blob/4a89a9ed71429900f60653291de4c64cc8fd50ab/src/search.ts#L204
      if (searchResult.json() instanceof Error) {
        // deno-lint-ignore no-explicit-any
        const error = searchResult.json() as any;
        const { status = "", message: apiMessage = "" } = error.response?.data ??
          {};

        if (status === 40101 || status === 42601) {
          return sendTgMessage(
            chatId,
            `Truecaller responded with an account error: \`${apiMessage}\`\\.\n\nMake sure your account is still valid by login into the official app\\.\n\nTry to /login here again after checking\\.`,
            true,
          );
        }

        throw searchResult.json();
      }

      reportEvent("/search");

      return sendTgMessage(chatId, searchResult.getName());
    } catch (error) {
      const text = mapErrorToMessage(error);

      if (!text) reportErrorToSentry(error, errorChatId);

      if (errorChatId === undefined) {
        return new Response(null, { status: 200 });
      }

      return sendTgMessage(
        errorChatId,
        text ??
          "Internal server error!\nIt's been reported and will be fixed if possible.",
      );
    }
  },
);

// deno-lint-ignore no-explicit-any
function mapErrorToMessage(error: any): string | undefined {
  // https://github.com/sumithemmadi/truecallerjs/blob/a9259f85d828e0fbe16b6adf6f1142ae6d0d5aa5/src/login.ts#L60C22-L60C43
  if (error?.message === "Invalid phone number.") return error.message;

  if (!error?.isAxiosError) return undefined;

  // AxiosResponse typedef:
  // https://github.com/axios/axios/blob/e7b7253f876a5e55d5cc39ef37d15d6d72ec6a5b/index.d.ts#L396
  const status: number | undefined = error.response?.data?.status ??
    error.response?.status ?? error.status;

  switch (status) {
    case 400:
      // During number search
      return "Invalid phone number. \n\nMake sure number is in proper international format.";
    case 40003:
      // During OTP request
      return "Invalid phone number. \n\nCheck if you can login to Truecaller website/app first. If it still doesn't work, unfortunately, this bot will not work for you.";
    case 40101:
      // During token verification or when number is not associated with a Truecaller account
      return "Invalid token or login credentials. Check if you can login to Truecaller website/app first.";
    case 429: {
      const timeoutSeconds: number = error.response?.data?.timeoutSeconds ?? 0;
      return `Too many requests.\n\nTruecaller gave you a timeout for ${timeoutSeconds} seconds. Next time try to limit to a few requests per minute.`;
    }
    case 45101:
      return "Unavailable for legal reasons. Try with a non-EU account.";
    case 500:
    case 503:
      return "Truecaller service is down. Please try again a bit later.";
  }

  return undefined;
}

/**
 * Sends a message to a telegram bot.
 *
 * Don't forget to escape the text if MarkdownV2 formatting is enabled.
 * Escaping Rules: https://core.telegram.org/bots/api#markdownv2-style
 */
function sendTgMessage(
  chatId: number,
  text: string,
  markdownFormatted = false,
) {
  return new Response(
    JSON.stringify(
      {
        method: "sendMessage",
        chat_id: chatId,
        parse_mode: markdownFormatted ? "MarkdownV2" : undefined,
        link_preview_options: { is_disabled: true },
        text,
      } satisfies BotParams<"sendMessage">,
    ),
    {
      headers: {
        "Content-Type": "application/json",
      },
    },
  );
}

function sendTypingIndicator(chatId: number): void {
  fetch(
    `https://api.telegram.org/bot${
      Deno.env.get(
        "TG_THIS_BOT_TOKEN",
      )
    }/sendChatAction`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        chat_id: chatId,
        action: "typing",
      }),
    },
  ).catch(console.error);
}

/** Optional error reporting to Sentry.io. */
// deno-lint-ignore no-explicit-any
function reportErrorToSentry(error: any, chatId?: number): void {
  if (!SENTRY_DSN) {
    console.warn(
      "Optional env var 'SENTRY_DSN' is not set. Skipping error reporting.",
    );

    return;
  }

  Sentry.captureException(error, {
    user: { id: chatId },
    contexts: {
      "error_json": error.name === "AxiosError"
        ? error.toJSON()
        : JSON.stringify(error, Object.getOwnPropertyNames(error)),
    },
  });
}

/** Optional event reporting to an umami.is instance. */
function reportEvent(eventName: BotCommand) {
  const EVENT_PING_URL = Deno.env.get("EVENT_PING_URL");
  const EVENT_PING_PROJECT_ID = Deno.env.get("EVENT_PING_PROJECT_ID");

  if (!(EVENT_PING_URL && EVENT_PING_PROJECT_ID)) {
    console.warn(
      "EVENT_PING_* env vars are not set. Skipping event reporting.",
    );
    return;
  }

  return fetch(EVENT_PING_URL, {
    method: "POST",
    headers: {
      "User-Agent": "telegram (truecallerjs;)",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      type: "event",
      payload: {
        website: EVENT_PING_PROJECT_ID,
        url: eventName,
      },
    }),
  }).catch(reportErrorToSentry);
}
