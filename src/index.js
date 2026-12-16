// 2026-10-23 23:15 変更済み
import { syncCourseToCalendar } from "./calendar.js";

const headers = { "content-type": "application/json; charset=utf-8", "Cache-Control": "no-store" };

const defaultCourseSettings = {
  introText:
    "博多駅から徒歩約10分。お席のみのご予約から、コース料理のご予約まで承ります。ご希望の内容をお選びのうえ、フォームよりお申し込みください。",
  courseNotice:
    "福林コース・招福コースは2名様から、家族コースは2〜4名様で承ります。コース料理のご予約は午後の時間帯をお選びください。",
  decemberNotice:
    "年末年始はご予約を承れない場合があります。その場合、080-3981-1369からお電話することがありますので、あらかじめご了承ください。",
  regularAlcoholAmount: 2000,
  familyAlcoholAmount: 2500,
  softDrinkAmount: 500,
  courses: [
    { name: "福林コース", amount: 3000, priceType: "perPerson", minPeople: 2, maxPeople: 45, dishes: ["前菜4種", "エビチリソース 🌶️", "我が家の酢豚", "揚げ物2種（鶏唐揚げ・春巻き）", "手作り焼き餃子", "マーボー豆腐 🌶️🌶️🌶️", "チャーハン", "玉子スープ", "日替わりデザート"] },
    { name: "招福コース", amount: 3500, priceType: "perPerson", minPeople: 2, maxPeople: 45, dishes: ["前菜5種", "大きなエビチリソース 🌶️", "我が家の酢豚", "揚げ物2種（鶏唐揚げ・春巻き）", "手作り焼き餃子", "海鮮三種炒め", "ピーマンと牛肉の炒め", "チャーハン", "フカヒレスープ", "日替わりデザート"] },
    { name: "家族コース", amount: 5800, priceType: "fixed", minPeople: 2, maxPeople: 4, dishes: ["前菜3種", "油淋鶏（揚げ鶏肉のネギ醤油かけ）", "チャーハン", "マーボー豆腐 🌶️🌶️🌶️", "エビのチリソース炒め 🌶️", "焼き餃子", "玉子スープ"] },
  ],
};

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

function clean(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function number(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function reference() {
  return `C-${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
}

function validTime(value) {
  return ["13:00", "13:30", "17:30", "18:00", "18:30", "19:00", "19:30", "20:00", "20:30", "21:00", "21:30"].includes(value);
}

const SEAT_CAPACITY = { round: 2, tatami: 4, long: 12 };
const OCCUPANCY = `WITH occupied AS (
  SELECT
    COALESCE(SUM(CASE WHEN seat_preference='円卓席' THEN 1
      WHEN seat_preference IN ('畳席','お座敷席','小上がり座敷席','長い卓','入口側テーブル席') THEN 0 ELSE 2 END),0) AS round_used,
    COALESCE(SUM(CASE WHEN seat_preference IN ('畳席','お座敷席','小上がり座敷席') THEN 1
      WHEN seat_preference IN ('円卓席','長い卓','入口側テーブル席') THEN 0 ELSE 4 END),0) AS tatami_used,
    COALESCE(SUM(CASE WHEN seat_preference IN ('長い卓','入口側テーブル席') THEN people
      WHEN seat_preference IN ('円卓席','畳席','お座敷席','小上がり座敷席') THEN 0 ELSE 12 END),0) AS long_used,
    COUNT(*) AS active_count
  FROM course_reservations
  WHERE reservation_date=? AND status IN ('new','handled','paid','complete') AND trashed_at IS NULL
    AND time(reservation_time) < time(?, '+2 hours')
    AND time(reservation_time, '+2 hours') > time(?)
)`;
function seatRemaining(occupied) {
  return {
    round: Math.max(0, SEAT_CAPACITY.round - Number(occupied.round_used || 0)),
    tatami: Math.max(0, SEAT_CAPACITY.tatami - Number(occupied.tatami_used || 0)),
    long: Math.max(0, SEAT_CAPACITY.long - Number(occupied.long_used || 0)),
    group: Number(occupied.active_count || 0) === 0,
  };
}
async function getSeatRemaining(env, date, time) {
  const row = await env.DB.prepare(OCCUPANCY + " SELECT * FROM occupied").bind(date, time, time).first();
  return seatRemaining(row || {});
}
const insertWithSeat = (column) => OCCUPANCY + `,
chosen AS (
 SELECT CASE
   WHEN ?='特になし' THEN CASE
     WHEN ?>12 THEN '団体相談'
     WHEN long_used+?<=12 THEN '長い卓'
     WHEN tatami_used<4 THEN '畳席'
     WHEN round_used<2 THEN '円卓席'
     ELSE '' END
   ELSE ? END AS seat
 FROM occupied
)
INSERT INTO course_reservations
(public_ref,reservation_type,customer_name,customer_email,customer_phone,people,reservation_date,reservation_time,seat_preference,course_name,drink_plan,per_person_amount,total_amount,course_dishes,notes,status)
SELECT ?,?,?,?,?,?,?,?,chosen.seat,?,?,?,?,?,?,'new'
FROM occupied CROSS JOIN chosen
WHERE NOT EXISTS (
  SELECT 1 FROM course_reservation_availability WHERE ${column}=? AND is_open=0
) AND NOT EXISTS (
  SELECT 1 FROM course_full_sessions WHERE reservation_date=? AND service=? AND is_full=1
) AND ((chosen.seat='円卓席' AND round_used<2)
   OR (chosen.seat='畳席' AND tatami_used<4)
   OR (chosen.seat='長い卓' AND long_used+?<=12)
   OR (chosen.seat='団体相談' AND active_count=0))`;

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0,10) === value;
}

function normalizeSettings(value) {
  const source = value && typeof value === "object" ? value : {};
  const rawCourses = Array.isArray(source.courses) ? source.courses : [];
  const courses = rawCourses.slice(0, 10).map((item, index) => {
    const fallback = defaultCourseSettings.courses[index] || defaultCourseSettings.courses[0];
    const row = item && typeof item === "object" ? item : {};
    const minPeople = number(row.minPeople, fallback.minPeople, 1, 45);
    return {
      name: clean(row.name, 60) || fallback.name,
      amount: number(row.amount, fallback.amount, 0, 100000),
      priceType: row.priceType === "fixed" ? "fixed" : row.priceType === "perPerson" ? "perPerson" : fallback.priceType,
      minPeople,
      maxPeople: Math.max(minPeople, number(row.maxPeople, fallback.maxPeople, 1, 45)),
      dishes: (Array.isArray(row.dishes) ? row.dishes : fallback.dishes).slice(0, 20).map((dish) => clean(String(dish), 120)).filter(Boolean),
    };
  });
  return {
    introText: clean(source.introText, 500) || defaultCourseSettings.introText,
    courseNotice: clean(source.courseNotice, 500) || defaultCourseSettings.courseNotice,
    decemberNotice: clean(source.decemberNotice, 500) || defaultCourseSettings.decemberNotice,
    regularAlcoholAmount: number(source.regularAlcoholAmount, defaultCourseSettings.regularAlcoholAmount, 0, 100000),
    familyAlcoholAmount: number(source.familyAlcoholAmount, defaultCourseSettings.familyAlcoholAmount, 0, 100000),
    softDrinkAmount: number(source.softDrinkAmount, defaultCourseSettings.softDrinkAmount, 0, 100000),
    courses: courses.length ? courses : defaultCourseSettings.courses,
  };
}

async function getCourseSettings(env) {
  try {
    const row = await env.DB.prepare("SELECT content_json FROM course_site_settings WHERE id=1").first();
    return row?.content_json ? normalizeSettings(JSON.parse(row.content_json)) : defaultCourseSettings;
  } catch {
    return defaultCourseSettings;
  }
}

// Only cache the schema, never the booking status. The admin Worker shares this D1 database.
const columnsByDatabase = new WeakMap();
async function availabilityColumn(env) {
  const db = env.DB;
  if (columnsByDatabase.has(db)) return columnsByDatabase.get(db);
  await db.prepare("CREATE TABLE IF NOT EXISTS course_reservation_availability (date TEXT PRIMARY KEY,is_open INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
  const columns = await db.prepare("PRAGMA table_info(course_reservation_availability)").all();
  const column = columns.results.some(row => row.name === "date") ? "date" : "reservation_date";
  await db.prepare(`CREATE TABLE IF NOT EXISTS course_full_sessions (
    reservation_date TEXT NOT NULL, service TEXT NOT NULL CHECK(service IN ('lunch','dinner')),
    is_full INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(reservation_date,service))`).run();
  // Reopening keeps a row with is_full=0, so a cold start never undoes a staff change.
  await db.prepare(`INSERT OR IGNORE INTO course_full_sessions (reservation_date,service,is_full)
    VALUES ('2026-12-18','dinner',1),('2026-12-27','dinner',1)`).run();
  columnsByDatabase.set(db, column);
  return column;
}
function serviceAt(time) {
  return time < "17:30" ? "lunch" : "dinner";
}
async function bookingBlock(env, column, date, time) {
  const row = await env.DB.prepare(`
    SELECT 'closed' AS reason FROM course_reservation_availability WHERE ${column}=? AND is_open=0
    UNION ALL
    SELECT 'full' AS reason FROM course_full_sessions WHERE reservation_date=? AND service=? AND is_full=1
    LIMIT 1`).bind(date,date,serviceAt(time)).first();
  return row?.reason || null;
}
async function availability(env) {
  const column = await availabilityColumn(env);
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0,10);
  const closed = await env.DB.prepare(`SELECT ${column} AS date FROM course_reservation_availability
    WHERE is_open=0 AND ${column}>=? ORDER BY ${column}`).bind(today).all();
  const full = await env.DB.prepare(`SELECT reservation_date AS date,service FROM course_full_sessions
    WHERE is_full=1 AND reservation_date>=? ORDER BY reservation_date,service`).bind(today).all();
  return { closedDates: closed.results.map(row => row.date), fullSessions: full.results };
}

function yen(amount) {
  return `￥${Number(amount).toLocaleString("ja-JP")}`;
}

function calculatePrice(settings, course, people, drinkId, visitDate) {
  const courseAmount = course.priceType === "fixed" ? course.amount : course.amount * people;
  const drinkAmount = drinkId === "alcohol"
    ? (course.priceType === "fixed" ? settings.familyAlcoholAmount : settings.regularAlcoholAmount) * people
    : drinkId === "softdrink"
      ? settings.softDrinkAmount * people
      : 0;
  const drinkLabel = drinkId === "alcohol"
    ? "2時間飲み放題（90分オーダーストップ）"
    : drinkId === "softdrink"
      ? "ソフトドリンク飲み放題"
      : "希望しない";
  const discount = visitDate <= "2026-12-31" ? Math.min(courseAmount, people * 200) : 0;
  const total = courseAmount - discount + drinkAmount;
  return {
    total, discount, courseAmount, drinkAmount,
    perPerson: Math.round(total / people),
    drinkLabel,
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/api/course-settings") {
      return reply({ settings: await getCourseSettings(env) });
    }

    if (request.method === "GET" && url.pathname === "/api/availability") {
      return reply(await availability(env));
    }

    if (request.method === "GET" && url.pathname === "/api/seat-availability") {
      const date = url.searchParams.get("date") || "";
      const time = url.searchParams.get("time") || "";
      if (!validDate(date) || !validTime(time)) return reply({ error: "日時を選択してください。" }, 400);
      const blocked = await bookingBlock(env, await availabilityColumn(env), date, time);
      if (blocked) return reply({ blocked, remaining: { round: 0, tatami: 0, long: 0, group: false } });
      const remaining = await getSeatRemaining(env, date, time);
      return new Response(JSON.stringify({ remaining }), {
        headers: { ...headers, "Cache-Control": "no-store, max-age=0" },
      });
    }

    if (request.method === "POST" && url.pathname === "/api/reservations") {
      let payload;
      try { payload = await request.json(); } catch { return reply({ error: "入力内容を確認してください。" }, 400); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return reply({ error: "入力内容を確認してください。" }, 400);
      const name = clean(payload.name, 80);
      const email = clean(payload.email, 180).toLowerCase();
      const tel = clean(payload.tel, 30);
      const date = clean(payload.date, 10);
      const time = clean(payload.time, 5);
      const reservationType = clean(payload.rtype, 30);
      const people = Number(payload.people);

      if (
        !name ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        !tel ||
        !validDate(date) ||
        !validTime(time) ||
        !["お席のみ","コース料理"].includes(reservationType) ||
        !Number.isInteger(people) ||
        people < 1 ||
        people > 45
      ) {
        return reply({ error: "必須項目を確認してください。" }, 400);
      }

      const column = await availabilityColumn(env);
      const blocked = await bookingBlock(env, column, date, time);
      if (blocked === "full") {
        const service = serviceAt(time) === "dinner" ? "夜" : "昼";
        return reply({ error: `この日の${service}は満席です。別の日時をお選びください。` }, 409);
      }
      if (blocked === "closed") {
        return reply({ error: "選択された日は、現在ご予約を受け付けておりません。別の日をお選びください。" }, 400);
      }

      const day = new Date(`${date}T00:00:00Z`).getUTCDay();
      if ((day === 0 || reservationType === "コース料理") && time < "17:30") {
        return reply({ error: "日曜・コース料理のご予約は、夜の営業時間をお選びください。" }, 400);
      }
      if (reservationType === "コース料理" && time > "20:00") {
        return reply({ error: "コース料理は閉店までのご利用時間を確保するため、20:00までをお選びください。" }, 400);
      }
      const requestedAt = new Date(`${date}T${time}:00+09:00`);
      if (requestedAt.getTime() < Date.now() + 60 * 60 * 1000) {
        return reply({ error: "当日のご予約は、希望時刻の1時間前までです。" }, 400);
      }

      const settings = await getCourseSettings(env);
      const courseName = clean(payload.course, 100);
      const selectedCourse = reservationType === "コース料理" ? settings.courses.find((course) => course.name === courseName) : null;
      const drinkId = ["none", "alcohol", "softdrink"].includes(payload.drink_id) ? payload.drink_id : "none";

      if (reservationType === "コース料理" && selectedCourse && (people < selectedCourse.minPeople || people > selectedCourse.maxPeople)) {
        return reply({ error: `${selectedCourse.name}は${selectedCourse.minPeople}〜${selectedCourse.maxPeople}名様でお選びください。` }, 400);
      }

      if (reservationType === "コース料理" && !selectedCourse && courseName !== "まだ決めていない・相談したい") {
        return reply({ error: "コースを選び直してください。" }, 400);
      }
      const requestedSeat = clean(payload.seat, 100);
      if (!["円卓席", "畳席", "長い卓", "団体相談", "特になし"].includes(requestedSeat) ||
          (people > 12 && !["団体相談", "特になし"].includes(requestedSeat)) ||
          (people <= 12 && requestedSeat === "団体相談")) {
        return reply({ error: "人数に合う席を選び直してください。13名様以上は団体相談をお選びください。" }, 400);
      }
      const price = selectedCourse ? calculatePrice(settings, selectedCourse, people, drinkId, date) : null;
      if (price && payload.quotedTotal !== undefined && payload.quotedTotal !== price.total) {
        return reply({ error: "コース料金が変更されました。ページを再読み込みして金額をご確認ください。" }, 409);
      }
      const publicRef = reference();
      // 判定と保存を1つのSQL文にし、同時申込みでも最後の枠を重複販売しない。
      const created = await env.DB.prepare(insertWithSeat(column))
        .bind(
          date, time, time,
          requestedSeat, people, people, requestedSeat,
          publicRef, reservationType, name, email, tel, people, date, time,
          courseName,
          price ? price.drinkLabel : clean(payload.drink_plan, 160),
          price ? yen(price.perPerson) : clean(payload.course_price, 120),
          price ? yen(price.total) : clean(payload.reservation_amount, 80),
          selectedCourse ? selectedCourse.dishes.join(" / ") : clean(payload.course_dishes, 2000),
          clean(payload.note, 1000),
          date, date, serviceAt(time), people,
        )
        .run();
      if (!created.meta?.changes) {
        return reply({ error: "この日時のご希望のお席は満席になりました。別のお席または日時をお選びください。" }, 409);
      }
      const reservationId = Number(created.meta.last_row_id);
      const row = await env.DB.prepare("SELECT * FROM course_reservations WHERE id=?").bind(reservationId).first();
      const calendar = row ? await syncCourseToCalendar(env,row) : {state:"error"};
      return reply({ ok:true,publicRef,price,calendarSynced:calendar.state==="synced" },201);
    }

    if (request.method === "POST" && url.pathname === "/api/cancellations") {
      let payload;
      try { payload = await request.json(); } catch { return reply({ error: "入力内容を確認してください。" }, 400); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return reply({ error: "入力内容を確認してください。" }, 400);
      const name = clean(payload.name, 80);
      const email = clean(payload.email, 180).toLowerCase();
      const tel = clean(payload.tel, 30);
      if (!name || !email || !tel) return reply({ error: "お名前・メールアドレス・電話番号を入力してください。" }, 400);

      const publicRef = clean(payload.publicRef, 40).toUpperCase();
      const refFilter = publicRef ? " AND public_ref=?" : "";
      const matches = await env.DB.prepare(
        "SELECT * FROM course_reservations WHERE customer_name=? AND customer_email=? AND customer_phone=? AND status NOT IN ('cancelled','complete') AND trashed_at IS NULL" + refFilter + " ORDER BY reservation_date DESC, id DESC LIMIT 2",
      ).bind(name, email, tel, ...(publicRef ? [publicRef] : [])).all();
      if (matches.results.length > 1) return reply({ error: "複数の予約があります。キャンセルする予約の受付番号を入力してください。" }, 409);
      const row = matches.results[0];
      if (!row) return reply({ error: "一致する予約が見つかりませんでした。" }, 404);

      const result = await env.DB.prepare("UPDATE course_reservations SET status='cancelled', cancelled_at=CURRENT_TIMESTAMP WHERE id=? AND status NOT IN ('cancelled','complete') AND trashed_at IS NULL")
        .bind(row.id)
        .run();
      if (!result.meta.changes) return reply({error:"予約状況が変更されました。店舗にご確認ください。"}, 409);
      const calendar = await syncCourseToCalendar(env,{...row,status:"cancelled"});
      return reply({ ok:true,publicRef:row.public_ref,calendarSynced:calendar.state==="cancelled" });
    }

    return env.ASSETS.fetch(request);
  },
};

