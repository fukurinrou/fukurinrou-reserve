import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker from "../src/index.js";

function fixture(t) {
  t.mock.method(Date, "now", () => Date.parse("2026-12-15T17:00:00+09:00"));
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  db.exec("DROP TABLE course_full_sessions"); // Existing installation, before the automatic upgrade.
  const DB = { prepare(sql) {
    const stmt = db.prepare(sql);
    const wrap = args => ({
      bind: (...values) => wrap(values),
      first: () => stmt.get(...args) || null,
      all: () => ({ results: stmt.all(...args) }),
      run: () => {
        const result = stmt.run(...args);
        return { meta: { changes: result.changes, last_row_id: result.lastInsertRowid } };
      },
    });
    return wrap([]);
  }};
  const get = path => worker.fetch(new Request("https://example.invalid/api/" + path), {DB}).then(r => r.json());
  const book = body => worker.fetch(new Request("https://example.invalid/api/reservations", {
    method:"POST", body: JSON.stringify({date:"2026-12-18", time:"17:30", rtype:"お席のみ", seat:"特になし",
      name:"テスト", people:2, email:"test@example.invalid", tel:"000", ...body})
  }), {DB});
  return { db, get, book, DB };
}

test("evening closures apply to seats, groups, courses and availability, without blocking Friday lunch", async t => {
  const { db, get, book, DB } = fixture(t);
  assert.deepEqual((await get("availability")).fullSessions.map(s => s.date), ["2026-12-18","2026-12-27"]);
  for (const date of ["2026-12-18","2026-12-27"]) {
    for(const time of ["17:30","18:00","18:30","19:00","19:30","20:00","20:30","21:00","21:30"]) {
      const stock = await get("seat-availability?date=" + date + "&time=" + time);
      assert.deepEqual(stock.remaining, { round:0, tatami:0, long:0, group:false });
      assert.equal((await book({date,time})).status, 409);
    }
    assert.equal((await book({date,people:13})).status, 409);
    assert.equal((await book({date,rtype:"コース料理",course:"福林コース"})).status,409);
  }
  assert.equal((await book({date:"2026-12-27",time:"13:30"})).status,400);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM course_reservations").get().n,0);
  assert.equal((await book({time:"13:00"})).status,201);
  assert.equal((await book({time:"13:30"})).status,201);
  db.exec("UPDATE course_full_sessions SET is_full=0 WHERE reservation_date='2026-12-18'");
  await worker.fetch(new Request("https://example.invalid/api/availability"), {DB:{...DB}});
  assert.equal((await book({})).status,201);
  db.exec("INSERT INTO course_full_sessions(reservation_date,service,is_full) VALUES('2026-12-19','lunch',1)");
  assert.equal((await book({date:"2026-12-19",time:"13:00"})).status,409);
  assert.equal((await book({date:"2026-12-19"})).status,201);
  db.exec("INSERT INTO course_reservation_availability(reservation_date,is_open) VALUES('2026-12-19',0)");
  assert.equal((await book({date:"2026-12-19"})).status,400);
});

test("price is calculated from course settings and drinks server-side and saved once", async t => {
  const { db, book } = fixture(t);
  for(const [course,people,drink_id,total] of [
    ["福林コース",2,"none",5600],["招福コース",3,"alcohol",15900],
    ["家族コース",4,"none",5000],["家族コース",3,"softdrink",6700],["家族コース",2,"alcohol",10400]
  ]) {
    const query = { date:"2026-12-19",rtype:"コース料理",course,people,drink_id,reservation_amount:"￥1" };
    assert.equal((await book({...query,quotedTotal:1})).status,409);
    const response = await book({...query,quotedTotal:total});
    assert.equal(response.status,201);
    const {price,publicRef} = await response.json();
    assert.equal(price.total,total);
    assert.equal(price.discount,people * 200);
    const saved = db.prepare("SELECT * FROM course_reservations WHERE public_ref=?").get(publicRef);
    assert.equal(saved.total_amount,"￥" + total.toLocaleString("ja-JP"));
    assert.equal(saved.per_person_amount,"￥" + Math.round(total / people).toLocaleString("ja-JP"));
  }
  assert.equal((await (await book({date:"2026-12-21"})).json()).price,null);
  assert.equal((await (await book({date:"2026-12-22",rtype:"コース料理",course:"まだ決めていない・相談したい"})).json()).price,null);
});

test("discount follows the visit date, including New Year bookings made in December", async t => {
  const {book, db} = fixture(t);
  await book({date:"2026-12-18"});
  db.exec("UPDATE course_reservation_availability SET is_open=1 WHERE reservation_date='2026-12-31'");
  const course = {rtype:"コース料理",course:"福林コース"};
  const dec = await book({...course,date:"2026-12-31",quotedTotal:5600});
  assert.equal((await dec.json()).price.discount,400);
  const january = {...course,date:"2027-01-04"};
  assert.equal((await book({...january,quotedTotal:5600})).status,409);
  const result = await book({...january,quotedTotal:6000});
  assert.equal((await result.json()).price.discount,0);
  const family = await book({...january,course:"家族コース",people:4,drink_id:"softdrink"});
  assert.equal((await family.json()).price.total,7800);
});

test("a cancellation cannot overwrite a reservation completed between lookup and update", async t => {
  const {db, book, DB} = fixture(t);
  const booking = await book({date:"2026-12-21"});
  assert.equal(booking.status, 201);
  const { publicRef } = await booking.json();
  const cancel = database => worker.fetch(new Request("https://example.invalid/api/cancellations", {
    method:"POST", body:JSON.stringify({name:"テスト",email:"test@example.invalid",tel:"000",publicRef})
  }), { DB:database });
  const racing = { prepare(sql) {
    if (sql.startsWith("UPDATE course_reservations SET status='cancelled'")) {
      db.exec("UPDATE course_reservations SET status='complete'");
    }
    return DB.prepare(sql);
  }};
  assert.equal((await cancel(racing)).status, 409);
  assert.equal(db.prepare("SELECT status FROM course_reservations").get().status, "complete");
  db.exec("UPDATE course_reservations SET status='new'");
  assert.equal((await cancel(DB)).status, 200);
  assert.equal((await cancel(DB)).status, 404);
});
