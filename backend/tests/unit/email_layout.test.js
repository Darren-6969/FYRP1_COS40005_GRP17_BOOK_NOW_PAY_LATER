import { test } from "node:test";
import assert from "node:assert/strict";
import {
  brandedEmail,
  bookingSubmittedTemplate,
  BRANDED_LAYOUT_MARK,
} from "../../src/services/email_templates.js";

const booking = {
  bookingCode: "BNPL-0280",
  serviceName: "Civic 1.5L V Automatic",
  totalAmount: "410.00",
  operator: { companyName: "GoCar Scootbooking", logoUrl: "https://example.com/old-logo.png" },
};

test("booking emails carry the DriveNowMY brand, not the old one", () => {
  const html = bookingSubmittedTemplate({ booking, operatorUrl: "https://fypbnplquma.tech/operator/bookings/1" });
  assert.match(html, /DriveNow<\/span><span[^>]*>MY<\/span>/);
  assert.match(html, /Sent by DriveNowMY on behalf of GoCar Scootbooking\./);
  assert.doesNotMatch(html, />BNPL</, "old BNPL logo tile");
  assert.doesNotMatch(html, /Book Now Pay Later/);
  assert.doesNotMatch(html, /BNPL booking request/);
  assert.doesNotMatch(html, /old-logo\.png/, "operator logo stays out of the platform header");
});

test("the logo image is only used when the site has a public https address", () => {
  const saved = process.env.FRONTEND_URL;
  try {
    process.env.FRONTEND_URL = "https://fypbnplquma.tech/";
    assert.match(brandedEmail("<p>Hi</p>"), /src="https:\/\/fypbnplquma\.tech\/email\/drivenowmy-mark\.png"/);
    process.env.FRONTEND_URL = "http://localhost:5173";
    assert.doesNotMatch(brandedEmail("<p>Hi</p>"), /<img/);
  } finally {
    if (saved === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = saved;
  }
});

test("plain HTML is wrapped once, branded HTML is left alone", () => {
  const wrapped = brandedEmail("<p>Your code is 123456</p>");
  assert.ok(wrapped.startsWith(BRANDED_LAYOUT_MARK));
  assert.match(wrapped, /Your code is 123456/);
  assert.match(wrapped, /This is an automated email from DriveNowMY\./);
  assert.equal(brandedEmail(wrapped), wrapped);
  assert.equal(brandedEmail(undefined), undefined);
});

test("titles and operator names are escaped", () => {
  const html = brandedEmail("<p>x</p>", { title: "<b>Hi</b>", operator: { companyName: "A & B <Cars>" } });
  assert.match(html, /&lt;b&gt;Hi&lt;\/b&gt;/);
  assert.match(html, /A &amp; B &lt;Cars&gt;/);
});
