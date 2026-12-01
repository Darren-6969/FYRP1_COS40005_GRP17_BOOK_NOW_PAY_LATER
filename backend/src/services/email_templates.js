import { escapeHtml } from "../utils/escapeHTML.js";
import { BRAND } from "../constants/brand.js";

function formatMoney(value) {
  return new Intl.NumberFormat("en-MY", {
    style: "currency",
    currency: "MYR",
  }).format(Number(value || 0));
}

function formatDate(value) {
  if (!value) return "-";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "-";

  return new Intl.DateTimeFormat("en-MY", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kuala_Lumpur",
  }).format(date);
}

function formatDateTime(value) {
  if (!value) return "-";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "-";

  return new Intl.DateTimeFormat("en-MY", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Kuala_Lumpur",
  }).format(date);
}

function titleCase(value) {
  return String(value || "")
    .replaceAll("_", " ")
    .toLowerCase()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function safe(value, fallback = "-") {
  if (value === null || value === undefined || value === "") return fallback;
  return escapeHtml(value);
}

function getBookingRef(booking) {
  return booking?.bookingCode || booking?.id || "-";
}

function getInvoiceStatus(invoice, booking) {
  if (invoice?.status === "CANCELLED") return "VOID";
  if (booking?.payment?.status === "PAID") return "PAID";

  if (
    booking?.paymentDeadline &&
    new Date(booking.paymentDeadline) < new Date() &&
    booking?.payment?.status !== "PAID"
  ) {
    return "OVERDUE";
  }

  if (booking?.payment?.status === "PENDING_VERIFICATION") return "PARTIAL";

  return invoice?.status || "GENERATED";
}

function getReceiptNo(payment) {
  const paidDate =
    payment?.paidAt || payment?.updatedAt || payment?.createdAt || new Date();
  const year = new Date(paidDate).getFullYear();

  return `RCP-${year}${String(payment?.id || 0).padStart(4, "0")}`;
}

function getPaymentType(booking, payment) {
  const total = Number(booking?.totalAmount || 0);
  const paid = Number(payment?.amount || 0);

  return paid > 0 && paid < total ? "Deposit" : "Full Payment";
}

function getBalanceRemaining(booking, payment) {
  return Math.max(
    Number(booking?.totalAmount || 0) - Number(payment?.amount || 0),
    0
  );
}

function isPublicImageUrl(url) {
  return typeof url === "string" && /^https:\/\/.+/i.test(url);
}

// DriveNowMY email colours, taken from the public site.
const C = {
  ground: "#0f1a17",
  page: "#eef1ec",
  card: "#ffffff",
  ink: "#0f1a17",
  text: "#3d4a45",
  label: "#5b6b64",
  line: "#e1e7e3",
  soft: "#f5f7f5",
  brand: "#2a6b5c",
  brandSoft: "#e3efeb",
  accent: "#f0a063",
};

const FONT = "Arial,Helvetica,sans-serif";

// Marks HTML that already has the branded layout, so sendEmail does not wrap it twice.
export const BRANDED_LAYOUT_MARK = "<!-- drivenowmy-layout -->";

// Public https address of the web site, or null on local development.
function siteUrl() {
  const url = String(process.env.FRONTEND_URL || "").replace(/\/+$/, "");
  return isPublicImageUrl(url) ? url : null;
}

function brandHeader() {
  const base = siteUrl();
  const word = `<span style="color:#ffffff;">${BRAND.name}</span><span style="color:${C.accent};">${BRAND.suffix}</span>`;
  const mark = base
    ? `<td style="padding-right:12px;vertical-align:middle;"><img src="${base}${BRAND.emailLogoPath}" width="40" height="40" alt="" style="display:block;width:40px;height:40px;border:0;" /></td>`
    : "";

  return `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0">
      <tr>
        ${mark}
        <td style="vertical-align:middle;font-family:${FONT};font-size:20px;font-weight:700;letter-spacing:-0.3px;">
          ${base ? `<a href="${base}" style="text-decoration:none;">${word}</a>` : word}
        </td>
      </tr>
    </table>
  `;
}

function actionButton(text, url) {
  if (!text || !url) return "";
  return `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;">
      <tr>
        <td bgcolor="${C.accent}" style="background:${C.accent};border-radius:999px;">
          <a href="${url}" style="display:inline-block;padding:14px 26px;font-family:${FONT};font-size:15px;font-weight:700;line-height:1;color:${C.ink};text-decoration:none;border-radius:999px;">
            ${escapeHtml(text)}
          </a>
        </td>
      </tr>
    </table>
  `;
}

function baseTemplate({ title, body, buttonText, buttonUrl, operator, footerText }) {
  const operatorName = operator?.companyName ? escapeHtml(operator.companyName) : "";
  const sentBy = operatorName
    ? `Sent by ${BRAND.fullName} on behalf of ${operatorName}.`
    : `This is an automated email from ${BRAND.fullName}.`;
  const hasHeading = Boolean(title || operatorName);

  return `${BRANDED_LAYOUT_MARK}
    <div style="margin:0;padding:0;background:${C.page};">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
        <tr>
          <td align="center" style="padding:32px 16px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px;background:${C.card};border:1px solid ${C.line};border-radius:16px;border-collapse:separate;overflow:hidden;">
              <tr>
                <td bgcolor="${C.ground}" style="background:${C.ground};padding:20px 32px;border-radius:16px 16px 0 0;">
                  ${brandHeader()}
                </td>
              </tr>

              ${
                hasHeading
                  ? `
              <tr>
                <td style="padding:32px 32px 0;font-family:${FONT};">
                  ${operatorName ? `<p style="margin:0 0 8px;color:${C.brand};font-size:12px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;">${operatorName}</p>` : ""}
                  ${title ? `<h1 style="margin:0;color:${C.ink};font-size:24px;line-height:1.3;font-weight:700;">${escapeHtml(title)}</h1>` : ""}
                </td>
              </tr>`
                  : ""
              }

              <tr>
                <td style="padding:${hasHeading ? "20px" : "32px"} 32px 32px;font-family:${FONT};font-size:15px;line-height:1.6;color:${C.text};">
                  ${body}
                  ${actionButton(buttonText, buttonUrl)}
                </td>
              </tr>

              <tr>
                <td bgcolor="${C.soft}" style="background:${C.soft};padding:20px 32px;border-top:1px solid ${C.line};border-radius:0 0 16px 16px;font-family:${FONT};">
                  ${footerText ? `<p style="margin:0 0 8px;color:${C.text};font-size:13px;line-height:1.6;">${escapeHtml(footerText)}</p>` : ""}
                  <p style="margin:0;color:${C.label};font-size:12px;line-height:1.5;">${sentBy}</p>
                </td>
              </tr>
            </table>
          </td>
        </tr>
      </table>
    </div>
  `;
}

// Puts plain HTML from other modules (password reset, sign-in codes and so on)
// inside the branded layout. HTML that already has the layout is left alone.
export function brandedEmail(html, options = {}) {
  if (!html || html.includes(BRANDED_LAYOUT_MARK)) return html;
  return baseTemplate({ ...options, body: html });
}

function badge(label, type = "blue") {
  const colors = {
    blue: [C.brandSoft, C.brand],
    green: ["#dcfce7", "#15803d"],
    yellow: ["#fef3c7", "#b45309"],
    red: ["#fee2e2", "#b91c1c"],
    gray: ["#e1e7e3", "#3d4a45"],
  };

  const [bg, color] = colors[type] || colors.blue;

  return `
    <span style="display:inline-block;background:${bg};color:${color};padding:7px 12px;border-radius:999px;font-size:12px;font-weight:900;text-transform:uppercase;">
      ${label}
    </span>
  `;
}

function documentHeader({ title, number, dateLabel, dateValue, operator }) {
  return `
    <table style="width:100%;border-collapse:collapse;margin-bottom:22px;">
      <tr>
        <td style="vertical-align:top;">
          ${
            isPublicImageUrl(operator?.logoUrl)
              ? `<img src="${operator.logoUrl}" width="64" height="64" alt="${escapeHtml(operator?.companyName || "Operator")} logo" style="display:block;width:64px;height:64px;object-fit:contain;border-radius:12px;margin-bottom:10px;" />`
              : ""
          }
          <h2 style="margin:0;color:#0f1a17;font-size:26px;">${title}</h2>
          <p style="margin:6px 0 0;color:#5b6b64;font-weight:700;">
            ${safe(operator?.companyName, "Operator")}
          </p>
          <p style="margin:4px 0 0;color:#5b6b64;">
            ${safe(operator?.email, "")}
            ${safe(operator?.phone, "") ? ` · ${escapeHtml(operator.phone)}` : ""}          </p>
        </td>

        <td style="vertical-align:top;text-align:right;">
          <p style="margin:0;color:#5b6b64;font-size:12px;font-weight:800;text-transform:uppercase;">
            Reference No.
          </p>
          <p style="margin:4px 0 16px;color:#0f1a17;font-size:20px;font-weight:900;">
            ${number}
          </p>
          <p style="margin:0;color:#5b6b64;font-size:12px;font-weight:800;text-transform:uppercase;">
            ${dateLabel}
          </p>
          <p style="margin:4px 0 0;color:#0f1a17;font-weight:800;">
            ${dateValue}
          </p>
        </td>
      </tr>
    </table>
  `;
}

function infoCard(title, content) {
  return `
    <div style="background:#f5f7f5;border:1px solid #e1e7e3;border-radius:18px;padding:18px;">
      <h3 style="margin:0 0 10px;color:#0f1a17;font-size:16px;">${title}</h3>
      <div style="color:#3d4a45;font-size:14px;line-height:1.65;">
        ${content}
      </div>
    </div>
  `;
}

function twoColumnSection(left, right) {
  return `
    <table style="width:100%;border-collapse:separate;border-spacing:0 0;margin:18px 0;">
      <tr>
        <td style="width:50%;vertical-align:top;padding-right:9px;">
          ${left}
        </td>
        <td style="width:50%;vertical-align:top;padding-left:9px;">
          ${right}
        </td>
      </tr>
    </table>
  `;
}

function breakdownTable(rows) {
  return `
    <table style="width:100%;border-collapse:collapse;border:1px solid #e1e7e3;border-radius:18px;overflow:hidden;margin-top:12px;">
      <tbody>
        ${rows
          .map(
            (row, index) => `
              <tr style="background:${index % 2 === 0 ? "#ffffff" : "#f5f7f5"};">
                <td style="padding:13px 16px;color:#5b6b64;border-bottom:1px solid #e1e7e3;">
                  ${row.label}
                </td>
                <td style="padding:13px 16px;color:#0f1a17;text-align:right;border-bottom:1px solid #e1e7e3;font-weight:${row.strong ? "900" : "800"};">
                  ${row.value}
                </td>
              </tr>
            `
          )
          .join("")}
      </tbody>
    </table>
  `;
}

function bookingTable(booking) {
  return breakdownTable([
    {
      label: "Booking Reference",
      value: getBookingRef(booking),
    },
    {
      label: "Service",
      value: safe(booking?.serviceName),
    },
    {
      label: "Pick-up / Check-in",
      value: formatDateTime(booking?.pickupDate),
    },
    {
      label: "Return / Check-out",
      value: formatDateTime(booking?.returnDate),
    },
    {
      label: "Amount",
      value: formatMoney(booking?.totalAmount),
      strong: true,
    },
    {
      label: "Payment Deadline",
      value: formatDateTime(booking?.paymentDeadline),
    },
  ]);
}

export function bookingSubmittedTemplate({ booking, operatorUrl }) {
  return baseTemplate({
    title: "New Booking Request Received",
    buttonText: "Review Booking",
    buttonUrl: operatorUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">Dear Operator,</p>
      <p>A new booking request has been submitted and is waiting for your review.</p>
      ${bookingTable(booking)}
    `,
  });
}

export function bookingStatusTemplate({
  booking,
  status,
  customerUrl,
  bookingRejectedEmailText,
  bookingCancelledEmailText,
  bookingCompletedEmailText,
  emailFooterText,
  reason,
}) {
  const isRejected = status === "REJECTED";
  const isCancelled = status === "CANCELLED";
  const isCompleted = status === "COMPLETED";

  const customText =
    (isRejected && bookingRejectedEmailText) ||
    (isCancelled && bookingCancelledEmailText) ||
    (isCompleted && bookingCompletedEmailText) ||
    null;

  return baseTemplate({
    title: `Booking ${titleCase(status)}`,
    buttonText: "View Booking",
    buttonUrl: customerUrl,
    operator: booking?.operator,
    footerText: emailFooterText,
    body: `
      <p style="margin-top:0;">Dear ${safe(booking?.customer?.name, "Customer")
      },</p>

      ${
        customText
          ? `<p>${escapeHtml(customText)}</p>`
          : `
            <p>Your booking has been updated to:</p>
            <p style="margin:14px 0;">${badge(titleCase(status), "blue")}</p>
          `
      }

      ${
        isRejected && reason
          ? `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>`
          : ""
      }

      ${bookingTable(booking)}
    `,
  });
}

export function paymentRequestTemplate({
  booking,
  customerUrl,
  paymentRequestEmailText,
  paymentInstructions,
  emailFooterText,
  title = "Payment Required",
  intro = "Your booking has been accepted. Please complete the payment before the deadline.",
}) {
  return baseTemplate({
    title,
    buttonText: "Proceed to Payment",
    buttonUrl: customerUrl,
    operator: booking?.operator,
    footerText: emailFooterText,
    body: `
      <p style="margin-top:0;">Dear ${safe(booking?.customer?.name, "Customer")},</p>
      ${
        paymentRequestEmailText
          ? `<p>${escapeHtml(paymentRequestEmailText)}</p>`
          : `<p>${escapeHtml(intro)}</p>`
      }
      ${bookingTable(booking)}
      ${
        paymentInstructions
          ? `
            <h3 style="margin:22px 0 10px;color:#0f1a17;">How to Pay</h3>
            <div style="background:#e3efeb;border:1px solid #cfe3dc;border-radius:12px;padding:16px;color:#0f1a17;white-space:pre-line;">${escapeHtml(paymentInstructions)}</div>
          `
          : ""
      }
    `,
  });
}

export function alternativeSuggestionTemplate({ booking, customerUrl, introText, emailFooterText }) {
  return baseTemplate({
    title: "Alternative Booking Suggested",
    buttonText: "Review Alternative",
    buttonUrl: customerUrl,
    operator: booking?.operator,
    footerText: emailFooterText,
    body: `
      <p style="margin-top:0;">Dear ${safe(booking?.customer?.name, "Customer")},</p>
      ${
        introText
          ? `<p>${escapeHtml(introText)}</p>`
          : `<p>The original booking option is unavailable. The operator has suggested an alternative option.</p>`
      }

      <h3 style="margin:22px 0 10px;color:#0f1a17;">Original Booking</h3>
      ${bookingTable(booking)}

      <h3 style="margin:22px 0 10px;color:#0f1a17;">Suggested Alternative</h3>
      ${breakdownTable([
        {
          label: "Alternative Service",
          value: safe(booking?.alternativeServiceName),
        },
        {
          label: "Alternative Pick-up / Check-in",
          value: formatDateTime(booking?.alternativePickupDate || booking?.pickupDate),
        },
        {
          label: "Alternative Return / Check-out",
          value: formatDateTime(booking?.alternativeReturnDate || booking?.returnDate),
        },
        {
          label: "Alternative Amount",
          value: formatMoney(booking?.alternativePrice || booking?.totalAmount),
          strong: true,
        },
      ])}

      ${
        booking?.alternativeReason
          ? `<p style="margin-top:18px;"><strong>Reason:</strong> ${escapeHtml(booking?.alternativeReason)}</p>`
          : ""
      }

      <p>Please review the suggestion and choose whether to accept or reject it.</p>
    `,
  });
}

// Module 4: the operator's charges for customer-requested places, sent as an
// offer on the same car and dates. Figures come from the offer's pricing
// snapshot (sen), so the email shows what will be charged on acceptance.
export function locationChargeOfferTemplate({ booking, pricing, customerUrl, emailFooterText }) {
  const sen = (value) => formatMoney(Number(value || 0) / 100);
  const quote = pricing?.quote || {};
  const samePlace = pricing?.dropoffPoint?.id === "requested";
  const payInFull = Number(pricing?.depositPct) >= 100 || !pricing?.balanceSen;

  const placeRows = [];
  if (pricing?.requestedLocation) {
    placeRows.push(
      {
        label: samePlace ? "Requested pickup and return place" : "Requested pickup place",
        value: escapeHtml(pricing.requestedLocation),
      },
      { label: "Charge", value: sen(quote.pickupChargeSen), strong: true }
    );
  }
  if (pricing?.requestedDropoffLocation) {
    placeRows.push(
      { label: "Requested drop-off place", value: escapeHtml(pricing.requestedDropoffLocation) },
      { label: "Charge", value: sen(quote.dropoffChargeSen), strong: true }
    );
  }

  return baseTemplate({
    title: "Charge for Your Requested Place",
    buttonText: "Review and Respond",
    buttonUrl: customerUrl,
    operator: booking?.operator,
    footerText: emailFooterText,
    body: `
      <p style="margin-top:0;">Dear ${safe(booking?.customer?.name, "Customer")},</p>
      <p>
        ${safe(booking?.operator?.companyName, "The operator")} can hand over or collect your car at the
        place you requested, for an extra charge. Your car and dates are unchanged.
      </p>

      ${breakdownTable([
        ...placeRows,
        { label: "New total", value: sen(pricing?.totalSen), strong: true },
        payInFull
          ? { label: "Pay in full after you accept", value: sen(pricing?.depositSen) }
          : { label: "Deposit after you accept", value: sen(pricing?.depositSen) },
        ...(payInFull ? [] : [{ label: "Balance before pick-up", value: sen(pricing?.balanceSen) }]),
      ])}

      ${
        booking?.alternativeReason && booking.alternativeReason !== "Charge for the requested location"
          ? `<p style="margin-top:18px;"><strong>Note from the operator:</strong> ${escapeHtml(booking.alternativeReason)}</p>`
          : ""
      }

      <p>Accept to continue with the new total, or decline to close this booking. Nothing is charged until you accept.</p>
    `,
  });
}

export function customerAlternativeResponseTemplate({
  booking,
  accepted,
  operatorUrl,
}) {
  return baseTemplate({
    title: accepted ? "Customer Accepted Alternative" : "Customer Rejected Alternative",
    buttonText: "View Booking",
    buttonUrl: operatorUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">Dear Operator,</p>
      <p>
        ${safe(booking?.customer?.name, "The customer")} has ${
      accepted ? "accepted" : "rejected"
    } the alternative suggestion for booking <strong>${getBookingRef(
      booking
    )}</strong>.
      </p>
      ${bookingTable(booking)}
    `,
  });
}

export function receiptUploadedTemplate({ booking, operatorUrl }) {
  return baseTemplate({
    title: "Payment Receipt Uploaded",
    buttonText: "Verify Receipt",
    buttonUrl: operatorUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">Dear Operator,</p>
      <p>The customer has uploaded a payment receipt for verification.</p>
      ${bookingTable(booking)}
    `,
  });
}

/**
 * Merchant/operator email.
 * Customer should receive paymentReceiptTemplate instead.
 */
export function merchantPaymentConfirmedTemplate({
  booking,
  payment,
  operatorUrl,
}) {
  return baseTemplate({
    title: "Payment Confirmed",
    buttonText: "View Payment",
    buttonUrl: operatorUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">Dear Operator,</p>
      <p>A customer payment has been confirmed for the following booking.</p>

      ${twoColumnSection(
        infoCard(
          "Customer",
          `
            <p style="margin:0;"><strong>${safe(booking?.customer?.name)}</strong></p>
            <p style="margin:4px 0 0;">${safe(booking?.customer?.email)}</p>
          `
        ),
        infoCard(
          "Payment",
          `
            <p style="margin:0;">Method: <strong>${safe(payment?.method)}</strong></p>
            <p style="margin:4px 0 0;">Amount: <strong>${formatMoney(
              payment?.amount || booking?.totalAmount
            )}</strong></p>
            <p style="margin:4px 0 0;">Paid At: <strong>${formatDateTime(
              payment?.paidAt
            )}</strong></p>
          `
        )
      )}

      ${bookingTable(booking)}

      <p style="margin-top:18px;">
        The customer has been issued an official e-receipt.
      </p>
    `,
  });
}

/**
 * Kept for compatibility if old controller calls still reference it.
 * Prefer merchantPaymentConfirmedTemplate for operator and paymentReceiptTemplate for customer.
 */
export function paymentConfirmedTemplate({ booking, customerUrl }) {
  return baseTemplate({
    title: "Payment Confirmed",
    buttonText: "View Booking",
    buttonUrl: customerUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">Dear ${safe(booking?.customer?.name, "Customer")},</p>
      <p>Your payment for booking <strong>${getBookingRef(
        booking
      )}</strong> has been confirmed.</p>
      ${bookingTable(booking)}
    `,
  });
}

export function invoiceSentTemplate({ invoice, booking, customerUrl, paymentInstructions, emailFooterText, title = "Invoice Issued" }) {  const operator = booking?.operator || {};
  const status = getInvoiceStatus(invoice, booking);

  const subtotal = Number(invoice?.amount || booking?.totalAmount || 0);
  const amountPaid =
    booking?.payment?.status === "PAID" ? Number(booking?.payment?.amount || 0) : 0;
  const balanceRemaining = Math.max(subtotal - amountPaid, 0);
  const totalAmountDue = balanceRemaining || subtotal;

  return baseTemplate({
    title,
    buttonText: "View Invoice",
    buttonUrl: customerUrl,
    footerText: emailFooterText,
    operator: booking?.operator,
    body: `
      ${documentHeader({
        title: "Invoice",
        number: invoice?.invoiceNo || "-",
        dateLabel: "Issue Date",
        dateValue: formatDate(invoice?.issuedAt || invoice?.createdAt),
        operator,
      })}

      ${twoColumnSection(
        infoCard(
          "Bill To",
          `
            <p style="margin:0;"><strong>${safe(booking?.customer?.name, "Customer")}</strong></p>
            <p style="margin:4px 0 0;">${safe(booking?.customer?.email)}</p>
          `
        ),
        infoCard(
          "Invoice Details",
          `
            <p style="margin:0;">Invoice No.: <strong>${safe(invoice?.invoiceNo)}</strong></p>
            <p style="margin:4px 0 0;">Booking Ref: <strong>${getBookingRef(booking)}</strong></p>
            <p style="margin:4px 0 0;">Due Date: <strong>${formatDateTime(
              booking?.paymentDeadline
            )}</strong></p>
            <p style="margin:10px 0 0;">${badge(status, status === "PAID" ? "green" : status === "OVERDUE" ? "red" : status === "PARTIAL" ? "yellow" : "blue")}</p>
          `
        )
      )}

      <h3 style="margin:24px 0 10px;color:#0f1a17;">Booking Summary</h3>
      ${breakdownTable([
        {
          label: "Booking Reference",
          value: getBookingRef(booking),
        },
        {
          label: "Service Description",
          value: safe(booking?.serviceName),
        },
        {
          label: "Service Type",
          value: safe(booking?.serviceType),
        },
        {
          label: "Pick-up / Check-in",
          value: formatDateTime(booking?.pickupDate),
        },
        {
          label: "Return / Check-out",
          value: formatDateTime(booking?.returnDate),
        },
      ])}

      <h3 style="margin:24px 0 10px;color:#0f1a17;">Payment Breakdown</h3>
      ${breakdownTable([
        {
          label: "Subtotal",
          value: formatMoney(subtotal),
        },
        {
          label: "Deposit / Amount Paid",
          value: formatMoney(amountPaid),
        },
        {
          label: "Balance Remaining",
          value: formatMoney(balanceRemaining),
        },
        {
          label: "Total Amount Due",
          value: formatMoney(totalAmountDue),
          strong: true,
        },
      ])}

      <h3 style="margin:24px 0 10px;color:#0f1a17;">Payment Status</h3>
      <div style="background:#f5f7f5;border:1px solid #e1e7e3;border-radius:18px;padding:18px;">
        <p style="margin:0 0 12px;">Current Status: ${badge(
          status,
          status === "PAID"
            ? "green"
            : status === "OVERDUE"
            ? "red"
            : status === "PARTIAL"
            ? "yellow"
            : "blue"
        )}</p>

        <table style="width:100%;border-collapse:collapse;">
          <tr>
            <td style="padding:8px 0;color:#5b6b64;">Invoice Issued</td>
            <td style="padding:8px 0;text-align:right;font-weight:800;">
              ${formatDateTime(invoice?.issuedAt || invoice?.createdAt)}
            </td>
          </tr>
          ${
            booking?.payment?.paidAt
              ? `
                <tr>
                  <td style="padding:8px 0;color:#5b6b64;">Payment Received</td>
                  <td style="padding:8px 0;text-align:right;font-weight:800;">
                    ${formatDateTime(booking.payment.paidAt)}
                  </td>
                </tr>
              `
              : ""
          }
        </table>
      </div>

      ${
        paymentInstructions && status !== "PAID"
          ? `
            <h3 style="margin:24px 0 10px;color:#0f1a17;">How to Pay</h3>
            <div style="background:#e3efeb;border:1px solid #cfe3dc;border-radius:12px;padding:16px;color:#0f1a17;white-space:pre-line;">${escapeHtml(paymentInstructions)}</div>
          `
          : ""
      }
    `,
  });
}

export function paymentReceiptTemplate({ booking, payment, customerUrl }) {
  const operator = booking?.operator || {};
  const balance = getBalanceRemaining(booking, payment);
  const receiptNumber = getReceiptNo(payment);

  return baseTemplate({
    title: "Booking Confirmed & Official Receipt",
    buttonText: "View Booking",
    buttonUrl: customerUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">
        Dear ${safe(booking?.customer?.name, "Customer")},
      </p>

      <p>
        Your payment has been received and your booking is now fully confirmed.
        Please keep this official receipt for your records.
      </p>

      ${documentHeader({
        title: "Official Receipt",
        number: receiptNumber,
        dateLabel: "Payment Date",
        dateValue: formatDateTime(payment?.paidAt),
        operator,
      })}

      ${twoColumnSection(
        infoCard(
          "Received From",
          `
            <p style="margin:0;"><strong>${safe(booking?.customer?.name, "Customer")}</strong></p>
            <p style="margin:4px 0 0;">${safe(booking?.customer?.email)}</p>
          `
        ),
        infoCard(
          "Payment Detail",
          `
            <p style="margin:0;">Booking Ref: <strong>${getBookingRef(booking)}</strong></p>
            <p style="margin:4px 0 0;">Service: <strong>${safe(booking?.serviceName)}</strong></p>
            <p style="margin:4px 0 0;">Payment Method: <strong>${safe(payment?.method)}</strong></p>
            <p style="margin:4px 0 0;">Transaction ID: <strong>${safe(
              payment?.transactionId
            )}</strong></p>
            <p style="margin:4px 0 0;">Payment Type: <strong>${getPaymentType(
              booking,
              payment
            )}</strong></p>
          `
        )
      )}

      <h3 style="margin:24px 0 10px;color:#0f1a17;">Summary</h3>
      ${breakdownTable([
        {
          label: "Total Booking Value",
          value: formatMoney(booking?.totalAmount),
        },
        {
          label: "Amount Paid This Transaction",
          value: formatMoney(payment?.amount),
        },
        {
          label: "Amount Paid To Date",
          value: formatMoney(payment?.amount),
        },
        {
          label: "Balance Remaining",
          value: formatMoney(balance),
          strong: true,
        },
      ])}

      <div style="margin-top:20px;padding:16px;border-radius:18px;background:#e3efeb;color:#2a6b5c;text-align:center;font-weight:900;">
        This receipt is computer-generated and is valid without signature.
      </div>

      <p style="margin:16px 0 0;color:#5b6b64;font-size:13px;">
        Operator Contact: ${safe(operator?.email, "-")}
        ${operator?.phone ? ` · ${escapeHtml(operator.phone)}` : ""}
    `,
  });
}

export function autoRejectedBookingTemplate({
  booking,
  customerUrl,
  autoRejectedEmailText,
}) {
  return baseTemplate({
    title: "Booking Request Expired",
    buttonText: "View Booking",
    buttonUrl: customerUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">Dear ${safe(booking?.customer?.name, "Customer")},</p>

      ${
        autoRejectedEmailText
          ? `<p>${escapeHtml(autoRejectedEmailText)}</p>`
          : `
            <p>
              Your booking request has been automatically rejected because no operator action
              was taken before the booking response deadline.
            </p>
          `
      }

      ${bookingTable(booking)}
    `,
  });
}

// BNPLB-122 (FR-OP-002): sent to the operator's users once, at the reminder
// time they chose in Shop settings, before a request they have not answered
// is automatically rejected.
export function autoRejectReminderTemplate({
  booking,
  operatorUrl,
  responseDeadline,
  minutesLeft,
}) {
  const left = minutesLeft >= 60
    ? `${Math.floor(minutesLeft / 60)} hour${Math.floor(minutesLeft / 60) === 1 ? "" : "s"}${minutesLeft % 60 ? ` ${minutesLeft % 60} minutes` : ""}`
    : `${minutesLeft} minute${minutesLeft === 1 ? "" : "s"}`;

  return baseTemplate({
    title: "Booking Request About to Expire",
    buttonText: "Review Booking",
    buttonUrl: operatorUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">Dear Operator,</p>
      <p>
        This booking request is still waiting for your answer. If you do not
        accept, reject or make an offer within about ${escapeHtml(left)}
        (by ${escapeHtml(formatDateTime(responseDeadline))}), it will be
        rejected automatically and the customer will be told.
      </p>
      ${bookingTable(booking)}
    `,
  });
}

// BNPLB-184: a booking request took the last car of a listing on some dates.
export function stockExhaustedTemplate({ booking, listingName, datesText, alertUrl }) {
  return baseTemplate({
    title: "Fully Booked",
    buttonText: "Add or Move a Car",
    buttonUrl: alertUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">Dear Operator,</p>
      <p>
        ${escapeHtml(listingName)} is now fully booked on ${escapeHtml(datesText)}.
        Customers can't request it for those dates until a car is free.
      </p>
      <p>
        If you have another car of this model, raise the car count or move one
        from another branch so you don't miss the next request.
      </p>
      ${bookingTable(booking)}
    `,
  });
}

// Sent to the customer as soon as a booking request is recorded. No payment
// is taken at this point; the operator accepts, suggests an alternative or
// declines, and each of those sends its own email.
export function bookingRequestReceivedTemplate({ booking, customerUrl }) {
  const operatorName = safe(booking?.operator?.companyName, "the operator");
  return baseTemplate({
    title: "Booking Request Sent",
    buttonText: "View Booking",
    buttonUrl: customerUrl,
    operator: booking?.operator,
    body: `
      <p style="margin-top:0;">Dear ${safe(booking?.customer?.name, "Customer")},</p>
      <p>Your booking request has been sent to <strong>${operatorName}</strong>.
        Nothing has been charged yet.</p>
      <p>We will email you when the operator accepts your request, suggests an alternative or declines it.
        Once it is accepted, you can pay the deposit from your booking page.</p>
      ${breakdownTable([
        { label: "Booking Reference", value: getBookingRef(booking) },
        { label: "Service", value: safe(booking?.serviceName) },
        { label: "Pick-up / Check-in", value: formatDateTime(booking?.pickupDate) },
        { label: "Return / Check-out", value: formatDateTime(booking?.returnDate) },
        { label: "Booking Total", value: formatMoney(booking?.totalAmount), strong: true },
      ])}
    `,
  });
}

// Plain notice for platform admins when something needs them to act.
export function adminActionTemplate({ title, intro, rows = [], buttonText, buttonUrl }) {
  return baseTemplate({
    title,
    buttonText,
    buttonUrl,
    body: `
      <p style="margin-top:0;">${escapeHtml(intro)}</p>
      ${rows.length ? breakdownTable(rows.map((row) => ({ label: row.label, value: escapeHtml(String(row.value ?? "-")) }))) : ""}
    `,
  });
}


// Platform emails to an operator about their subscription (FR-SUB-002). They
// come from the platform, so the header carries the platform name and logo.
export function subscriptionNoticeTemplate({
  operator,
  title,
  badgeLabel,
  badgeType = "blue",
  paragraphs = [],
  facts = [],
  buttonText,
  buttonUrl,
}) {
  const factRows = facts
    .filter((fact) => fact && fact.value)
    .map(
      (fact) => `
        <tr>
          <td style="padding:9px 0;color:#5b6b64;width:42%;">${escapeHtml(fact.label)}</td>
          <td style="padding:9px 0;font-weight:800;color:#0f1a17;">${escapeHtml(fact.value)}</td>
        </tr>`
    )
    .join("");

  return baseTemplate({
    title,
    buttonText,
    buttonUrl,
    body: `
      <p style="margin-top:0;">Dear ${safe(operator?.companyName, "Operator")},</p>

      ${badgeLabel ? `<p>${badge(escapeHtml(badgeLabel), badgeType)}</p>` : ""}

      ${paragraphs.map((text) => `<p>${escapeHtml(text)}</p>`).join("")}

      ${
        factRows
          ? `<table style="width:100%;border-collapse:collapse;margin:18px 0;border-top:1px solid #e1e7e3;border-bottom:1px solid #e1e7e3;">${factRows}</table>`
          : ""
      }
    `,
  });
}
