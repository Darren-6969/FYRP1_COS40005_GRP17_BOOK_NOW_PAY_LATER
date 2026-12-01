import { uniqueOperatorSlug } from "../services/operator_storefront_service.js";
import crypto from "crypto";
import prisma from "../config/db.js";
import { bookingDriverName, bookingReturnDay, plainDateOf } from "../services/licence_check_service.js";
import { notifyStockExhausted } from "../services/availability_alert_service.js";
import bcrypt from "bcryptjs";
import { sendEmail } from "../services/email_service.js";
import { generateForecast, generateAnalytics } from "../services/sarima_service.js";
import { generateInvoiceForBooking } from "../services/invoice_service.js";
import { isSchedulePaymentEntryPaid } from "../services/payment_schedule_entry_service.js";
import { calculatePaymentDeadline } from "../services/payment_deadline_service.js";
import {
  notifyCustomerByBooking,
  notifyCustomerBookingRejected,
  notifyOperatorUsersByBooking,
  notifyMasterUsers,
} from "../services/notification_email_service.js";
import {
  alternativeSuggestionTemplate,
  locationChargeOfferTemplate,
  autoRejectedBookingTemplate,
  bookingStatusTemplate,
  invoiceSentTemplate,
  merchantPaymentConfirmedTemplate,
  paymentReceiptTemplate,
  paymentRequestTemplate,
} from "../services/email_templates.js";
import { parseMalaysiaLocalDateTime } from "../utils/datetime.js";
import { acceptBookingAndRequestPayment } from "../services/booking_accept_service.js";
import { parseId } from "../utils/parseId.js";
import { operatorBookingUrl } from "../utils/frontendUrls.js";
import { generateUserCode } from "../services/userCode.js";
import { generateApiKey } from "../utils/apiKey.js";
import {
  getPaymentConfirmationData,
  PAYMENT_TYPES,
} from "../services/payment_schedule_service.js";
import { recordSuccessfulPaymentEvents, recordCreditEvent } from "../services/customer_credit_service.js";
import {
  getOperatorDeadlineTierStatus,
  getPlatformDeadlinePolicy,
  validatePublishedDeadline,
} from "../services/platform_policy_service.js";
import { createAuditLog as writeAuditLog } from "../services/log_service.js";
import {
  transitionBookingStatus,
  promoteToReadyForPickup,
  isLicenceSatisfied,
  isPermitSatisfied,
  isInternationalPermitRequired,
  TERMINAL_BOOKING_STATUSES,
} from "../services/booking_status_service.js";
import { CANCELLERS, cancelBooking } from "../services/booking_cancellation_service.js";
import {
  carListingSelect,
  isCarBooking,
  isDriverBooking,
  isTourBooking,
  linkedBookingsInclude,
  mapCarBooking,
  mapDriverBooking,
  mapTourBooking,
  operatorResponseConfigSelect,
} from "../services/car_booking_view.js";
import {
  datesChanged,
  listAlternativeOptions,
  OFFER_KIND,
  offerKind,
  quoteAlternative,
} from "../services/car_requote_service.js";
import { fromSen } from "../services/car_pricing_service.js";
import { getPlatformSettings } from "../services/platform_settings_service.js";
import {
  buildOperatorSettlementReport,
  createSettlementCsv,
} from "../services/operator_settlement_report_service.js";
import {
  getListingLimit,
} from "../services/subscription_service.js";
import {
  changeOperatorSubscriptionPlan,
  recordSubscriptionPayment,
} from "../services/subscription_admin_service.js";
import { reactivateOperatorAccount, requestReactivation } from "../services/operator_activity_service.js";
import { INACTIVITY_GRACE_DAYS } from "../services/subscription_rules.js";
import { trackPaymentSuccess } from "../services/analytics_service.js";

const SETUP_TOKEN_EXPIRY_MS = 24 * 60 * 60 * 1000;

function hashSetupToken(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function toNumber(value) {
  return value == null ? 0 : Number(value);
}

function canAccessOperator(req) {
  return ["NORMAL_SELLER", "MASTER_SELLER"].includes(req.user?.role);
}

function bookingWhere(req) {
  if (req.user.role === "MASTER_SELLER") return {};
  return { operatorId: req.user.operatorId };
}

function bookingRelationWhere(req) {
  if (req.user.role === "MASTER_SELLER") return {};
  return { operatorId: req.user.operatorId };
}

function includeBookingRelations() {
  return {
    customer: {
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
      },
    },
    // BNPLB-181: the licence check belongs to the booking, so the page shows
    // the latest licence attached to this booking, not the customer's latest
    // upload for any booking.
    licenceDocuments: {
      orderBy: [{ submittedAt: "desc" }, { id: "desc" }],
      take: 1,
      select: {
        // id lets the booking page open the document after review,
        // when it is no longer in the review queue.
        id: true,
        status: true,
        submittedAt: true,
        reviewedAt: true,
        rejectionReason: true,
        holderName: true,
        expiresAt: true,
        issuingCountry: true,
        reusedFromId: true,
      },
    },
    // Latest International Driving Permit uploaded for this booking.
    permitDocuments: {
      orderBy: { submittedAt: "desc" },
      take: 1,
      select: {
        id: true,
        status: true,
        submittedAt: true,
        reviewedAt: true,
        rejectionReason: true,
        permitExpiryDate: true,
        originalName: true,
      },
    },
    operator: {
      select: {
        id: true,
        companyName: true,
        email: true,
        phone: true,
        logoUrl: true,
        // Response deadline settings for car booking requests.
        configs: operatorResponseConfigSelect(),
      },
    },
    payment: true,
    listing: {
      select: {
        ...carListingSelect(),
        // Used by the late return charge.
        hourlyRate: true,
      },
    },
    // The car suggested as an alternative (Module 3).
    alternativeListing: {
      select: carListingSelect(),
    },
    // Independent drivers (Phase 4): the car a driver's job serves, and the
    // drivers a car booking has.
    ...linkedBookingsInclude(),
    refunds: {
      orderBy: {
        createdAt: "desc",
      },
    },
    receipt: true,
    invoice: true,
    addons: {
      select: {
        id: true,
        listingAddonId: true,
        name: true,
        unit: true,
        unitPrice: true,
        quantity: true,
        totalPrice: true,
      },
    },

        pickupPoint: {
      select: {
        id: true,
        label: true,
        address: true,
        note: true,
      },
    },

    dropoffPoint: {
      select: {
        id: true,
        label: true,
        address: true,
        note: true,
      },
    },
  };
}

function mapPayment(payment) {
  if (!payment) return null;

  return {
    ...payment,
    amount: toNumber(payment.amount),
    downPaymentAmount: toNumber(payment.downPaymentAmount),
    finalPaymentAmount: toNumber(payment.finalPaymentAmount),
  };
}

function mapInvoice(invoice) {
  if (!invoice) return null;

  return {
    ...invoice,
    amount: toNumber(invoice.amount),
  };
}

// Only image data URLs (never SVG, which can carry script) and https links,
// the same rule the profile upload applies.
function safeProfileImage(value) {
  if (typeof value !== "string" || !value) return null;
  if (value.startsWith("data:image/svg")) return null;
  return value.startsWith("data:image/") || value.startsWith("https://") ? value : null;
}

// Customer with this booking's latest licence flattened into the fields the
// operator booking page reads. NOT_SUBMITTED when nothing was attached.
function mapBookingCustomer(customer, latest = null) {
  if (!customer) return customer;

  return {
    ...customer,
    licenceStatus: latest?.status || "NOT_SUBMITTED",
    licenceDocumentId: latest?.id || null,
    licenceSubmittedAt: latest?.submittedAt || null,
    licenceVerifiedAt:
      latest?.status === "APPROVED"
        ? latest.reviewedAt
        : null,
  };
}

function mapBooking(booking) {
  if (!booking) return null;

  const { permitDocuments, licenceDocuments, ...bookingRest } = booking;
  const licence = licenceDocuments?.[0] || null;

  return {
    ...bookingRest,

    customer:
      mapBookingCustomer(
        booking.customer,
        licence
      ),

    // BNPLB-180: what the customer entered for this booking's licence, shown
    // beside the driver name and return date the operator checks it against.
    licence: licence
      ? {
          id: licence.id,
          status: licence.status,
          rejectionReason: licence.rejectionReason,
          holderName: licence.holderName,
          expiresAt: plainDateOf(licence.expiresAt),
          issuingCountry: licence.issuingCountry,
          reused: Boolean(licence.reusedFromId),
          driverName: bookingDriverName(booking),
          returnDate: bookingReturnDay(booking),
        }
      : null,

    // IDP: whether this booking needs one (operator decision, else the
    // driver's licence country) and the latest upload for it.
    internationalPermitRequired:
      isInternationalPermitRequired(booking),
    permit: permitDocuments?.[0] || null,

    // Public platform car bookings (SRS 4.2.6): the same car, driver and
    // pricing snapshot view the customer sees. Null for tour and host bookings.
    car:
      isCarBooking(booking)
        ? mapCarBooking(booking)
        : null,

    tour:
      isTourBooking(booking)
        ? mapTourBooking(booking)
        : null,

    // An independent driver's job (Phase 4), with the car it serves.
    driverJob:
      isDriverBooking(booking)
        ? mapDriverBooking(booking)
        : null,

    totalAmount:
      toNumber(booking.totalAmount),

    lateReturnCharge:
      toNumber(
        booking.lateReturnCharge
      ),

    addons:
      (booking.addons || []).map(
        (addon) => ({
          ...addon,

          unitPrice:
            toNumber(
              addon.unitPrice
            ),

          totalPrice:
            toNumber(
              addon.totalPrice
            ),
        })
      ),

    payment:
      mapPayment(
        booking.payment
      ),

    refunds:
      (booking.refunds || []).map(
        (refund) => ({
          ...refund,

          paidAmount:
            Number(refund.paidAmount),

          amount:
            Number(refund.amount),
        })
      ),

    invoice:
      mapInvoice(
        booking.invoice
      ),
  };
}

async function findOperatorBooking(req, bookingId) {
  return prisma.booking.findFirst({
    where: {
      id: parseId(bookingId, "booking id"),
      ...bookingWhere(req),
    },
    include: includeBookingRelations(),
  });
}

async function autoCompletePaidBookings(_req) {
  // V2.6:
  // Booking completion is now handled manually by the
  // operator using the Return action.
  //
  // Keep this function temporarily because existing
  // dashboard/bookings code still calls it.
  return;
}

async function createAuditLog({ req, action, entityType, entityId, before, after, details = {} }) {
  return writeAuditLog({ req, action, entityType, entityId, before, after, details });
}

async function createCustomerNotification({
  booking,
  title,
  message,
  type,
  emailSubject,
  emailHtml,
}) {
  return notifyCustomerByBooking({
    booking,
    title,
    message,
    type,
    emailSubject,
    emailHtml,
  });
}

// Loads the operator's latest BNPL config for customer-email customization.
// Returns {} when none exists so callers can safely read optional fields.
async function getOperatorEmailConfig(operatorId) {
  const config = await prisma.bNPLConfig.findFirst({
    where: { operatorId },
    orderBy: { createdAt: "desc" },
  });
  return config || {};
}

async function generateOperatorCode() {
  const latest = await prisma.operator.findFirst({
    orderBy: {
      id: "desc",
    },
    select: {
      id: true,
    },
  });

  const nextNumber = (latest?.id || 0) + 1;
  return `OPR${String(nextNumber).padStart(4, "0")}`;
}

/**
 * Existing Master Seller operator management
 */

export async function createOperator(req, res, next) {
  try {
    if (process.env.ALLOW_LEGACY_OPERATOR_PROVISIONING !== "true") {
      return res.status(410).json({
        message: "Direct operator creation is disabled. Operators must submit an application for administrator review.",
        code: "OPERATOR_APPLICATION_REQUIRED",
      });
    }

    const {
      companyName,
      email,
      phone,
      logoUrl,
      operatorName,
      password,
      sendWelcomeEmail = true,
    } = req.body;

    if (!companyName || !email) {
      return res.status(400).json({
        message: "Company name and email are required",
      });
    }

    const loginPassword = password || "Password123!";
    const loginName = operatorName || `${companyName} Operator`;

    const existingOperator = await prisma.operator.findUnique({
      where: { email },
    });

    if (existingOperator) {
      return res.status(409).json({
        message: "Operator email already exists",
      });
    }

    const existingUser = await prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      return res.status(409).json({
        message: "A user account with this email already exists",
      });
    }

    /**
     * Important:
     * Do these BEFORE the transaction.
     * bcrypt.hash() can take time and may cause Prisma transaction timeout.
     */
    const operatorCode = await generateOperatorCode();
    const userCode = await generateUserCode("NORMAL_SELLER");
    const hashedPassword = await bcrypt.hash(loginPassword, 10);
    const apiKey = generateApiKey(); 

    const result = await prisma.$transaction(
      async (tx) => {
        const operator = await tx.operator.create({
          data: {
            operatorCode,
            slug: await uniqueOperatorSlug(companyName, tx),
            companyName,
            email,
            phone: phone || null,
            logoUrl: logoUrl || null,
            status: "ACTIVE",
            apiKeyHash: apiKey.hash,          
            apiKeyPrefix: apiKey.prefix,     
            apiKeyRotatedAt: new Date(),
          },
        });

        const user = await tx.user.create({
          data: {
            userCode,
            name: loginName,
            email,
            password: hashedPassword,
            role: "NORMAL_SELLER",
            emailVerifiedAt: null,
            operatorAccessLevel: "OWNER",
            operatorId: operator.id,
          },
          select: {
            id: true,
            userCode: true,
            name: true,
            email: true,
            role: true,
            operatorAccessLevel: true,
            operatorUserStatus: true,
            operatorId: true,
            createdAt: true,
          },
        });

        const platformSettings = await tx.platformSettings.upsert({
          where: { id: 1 },
          create: { id: 1 },
          update: {},
        });
        await tx.bNPLConfig.create({
          data: {
            operatorId: operator.id,
            paymentDeadlineDays: platformSettings.defaultPaymentDeadlineDays,
            allowReceiptUpload: true,
            autoCancelOverdue: true,
            invoiceLogoUrl: logoUrl || null,
            invoiceFooterText: `Thank you for using ${companyName}.`,
            manualPaymentNote:
              "Please upload your DuitNow/SPay receipt after payment.",
          },
        });

        return {
          operator,
          user,
        };
      },
      {
        timeout: 10000,
      }
    );

    /**
     * Audit log should be outside the transaction.
     * If audit logging fails, operator creation should not be rolled back.
     */
    await prisma.auditLog.create({
      data: {
        userId: req.user?.id || null,
        action: "OPERATOR_CREATED",
        entityType: "Operator",
        entityId: String(result.operator.id),
        details: {
          operatorCode,
          userCode,
          companyName,
          email,
          loginCreated: true,
        },
      },
    });

    if (sendWelcomeEmail) {
      await sendEmail({
        to: result.user.email,
        subject: "Your DriveNowMY operator account has been created",
        type: "OPERATOR_ACCOUNT_CREATED",
        relatedEntityType: "Operator",
        relatedEntityId: result.operator.id,
        userId: result.user.id,
        html: `
          <div style="font-family:Arial,sans-serif;line-height:1.6;">
            <h2>Operator account created</h2>
            <p>Hello ${result.user.name},</p>
            <p>Your operator account for <strong>${result.operator.companyName}</strong> has been created.</p>

            <table style="border-collapse:collapse;width:100%;max-width:520px;">
              <tr>
                <td style="padding:8px;border:1px solid #ddd;"><strong>Email</strong></td>
                <td style="padding:8px;border:1px solid #ddd;">${result.user.email}</td>
              </tr>
              <tr>
                <td style="padding:8px;border:1px solid #ddd;"><strong>Temporary Password</strong></td>
                <td style="padding:8px;border:1px solid #ddd;">${loginPassword}</td>
              </tr>
              <tr>
                <td style="padding:8px;border:1px solid #ddd;"><strong>Role</strong></td>
                <td style="padding:8px;border:1px solid #ddd;">Normal Seller / Operator</td>
              </tr>
            </table>

            <p>Please login using the temporary password above.</p>
          </div>
        `,
      });
    }

    if (typeof notifyMasterUsers === "function") {
      await notifyMasterUsers({
        title: "Operator created",
        message: `${result.operator.companyName} has been created as a BNPL operator.`,
        type: "OPERATOR_CREATED",
        relatedEntityType: "Operator",
        relatedEntityId: result.operator.id,
      });
    }

    res.status(201).json({
      message: "Operator and login account created successfully",
      operator: result.operator,
      user: result.user,
      apiKey: apiKey.key,
      apiKeyNotice: "Store this API key now. It will not be shown again.",
    });
  } catch (err) {
    if (err.code === "P2002") {
      return res.status(409).json({
        message:
          "Duplicate operator/user value detected. Please use another email or try again.",
        target: err.meta?.target,
      });
    }

    next(err);
  }
}

export async function getOperators(req, res, next) {
  try {
    const operators = await prisma.operator.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        bookings: {
          include: {
            payment: true,
          },
        },
        users: {
          select: {
            id: true,
            userCode: true,
            name: true,
            email: true,
            role: true,
            operatorAccessLevel: true,
            operatorUserStatus: true,
            createdAt: true,
          },
          orderBy: {
            createdAt: "asc",
          },
        },
        configs: true,
      },
    });

    res.json(operators);
  } catch (err) {
    next(err);
  }
}

/// Apply a subscription tier change (FR-SUB-003). An upgrade takes effect at
/// once; a downgrade withdraws every published listing instead of refusing.
export async function updateOperatorSubscriptionPlan(req, res, next) {
  try {
    const id = parseId(req.params.id, "operator id");
    const subscriptionPlan = String(req.body.subscriptionPlan || "").toUpperCase();

    if (!["FREE", "BASIC", "PREMIUM"].includes(subscriptionPlan)) {
      return res.status(400).json({ message: "Invalid subscription plan." });
    }

    const result = await changeOperatorSubscriptionPlan({
      operatorId: id,
      plan: subscriptionPlan,
      req,
    });

    const listingLimit = getListingLimit(subscriptionPlan, result.tiers);
    const publishedCount = await prisma.listing.count({
      where: { operatorId: id, status: "PUBLISHED" },
    });
    const withdrawn = result.withdrawnListingIds.length;

    res.json({
      message:
        `${result.operator.companyName} subscription plan updated to ${subscriptionPlan}.` +
        (withdrawn
          ? ` ${withdrawn} published listing${withdrawn === 1 ? " was" : "s were"} withdrawn, not deleted. The operator can republish up to ${listingLimit}.`
          : ""),
      operator: result.operator,
      subscription: {
        plan: subscriptionPlan,
        listingLimit,
        publishedCount,
        remaining: Math.max(0, listingLimit - publishedCount),
        listingsWithdrawn: withdrawn,
      },
    });
  } catch (err) {
    next(err);
  }
}

/// Record a subscription payment arranged outside Stripe (FR-SUB-002).
export async function recordOperatorSubscriptionPayment(req, res, next) {
  try {
    const id = parseId(req.params.id, "operator id");
    const result = await recordSubscriptionPayment({
      operatorId: id,
      amount: req.body.amount,
      paidOn: req.body.paidOn || null,
      paidUntil: req.body.paidUntil,
      reference: req.body.reference,
      note: req.body.note,
      req,
    });

    res.status(201).json({
      message: result.reactivated
        ? `Payment recorded. ${result.operator.companyName} is reactivated and listings are visible again.`
        : result.stillSuspended
          ? `Payment recorded, but ${result.operator.companyName} is suspended for inactivity and stays suspended until you reactivate the account.`
          : "Payment recorded.",
      stillSuspended: result.stillSuspended,
      reactivated: result.reactivated,
      payment: result.payment,
      operator: result.operator,
    });
  } catch (err) {
    next(err);
  }
}

/// Reactivate a suspended account at the operator's request (FR-SUB-004).
export async function reactivateOperatorSubscription(req, res, next) {
  try {
    const id = parseId(req.params.id, "operator id");
    const result = await reactivateOperatorAccount({
      operatorId: id,
      reason: req.body.reason,
      req,
    });

    res.json({
      message: `${result.operator.companyName} is reactivated. Its listings are visible again and the 90-day activity period starts over.`,
      operator: result.operator,
    });
  } catch (err) {
    next(err);
  }
}

/// A suspended operator asks the administrators to reactivate the account.
export async function requestOperatorReactivation(req, res, next) {
  try {
    if (!req.user.operatorId) {
      return res.status(400).json({ message: "No operator profile is linked to this account." });
    }

    await requestReactivation({
      operatorId: req.user.operatorId,
      user: req.user,
      message: req.body?.message,
      req,
    });

    res.status(201).json({ message: "Your request was sent. The administrator will reactivate your account." });
  } catch (err) {
    next(err);
  }
}

export async function getOperatorSubscriptionPayments(req, res, next) {
  try {
    const id = parseId(req.params.id, "operator id");
    const payments = await prisma.subscriptionPayment.findMany({
      where: { operatorId: id },
      orderBy: [{ paidOn: "desc" }, { id: "desc" }],
      take: 60,
    });
    res.json(payments);
  } catch (err) {
    next(err);
  }
}

/// Update company status (ACTIVE, SUSPENDED, PENDING)
export async function updateOperatorStatus(req, res, next) {
  try {
    const id = parseId(req.params.id, "operator id");
    const { status } = req.body;
    const reason = String(req.body.reason || "").trim();

    if (!["ACTIVE", "SUSPENDED", "PENDING"].includes(status)) {
      return res.status(400).json({ message: "Invalid company status" });
    }

    if (reason.length < 5) {
      return res.status(400).json({ message: "A status change reason of at least 5 characters is required." });
    }

    const currentOperator = await prisma.operator.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!currentOperator) return res.status(404).json({ message: "Operator/company not found" });

    const operator = await prisma.$transaction(async (tx) => {
      const updatedOperator = await tx.operator.update({
        where: { id },
        // Switching a company back on is a fresh start for the 90-day activity window.
        data: status === "ACTIVE"
          ? { status, lastActivityAt: new Date(), inactivityGraceStartedAt: null }
          : { status },
      });

      if (status === "SUSPENDED" || status === "PENDING") {
        await tx.refreshToken.deleteMany({
          where: { user: { operatorId: id } },
        });
      }

      return updatedOperator;
    });

    await createAuditLog({
      req,
      action: "COMPANY_STATUS_UPDATED",
      entityType: "Operator",
      entityId: id,
      before: { status: currentOperator.status },
      after: { status: operator.status },
      details: { status, reason },
    });

    let emailStatus;
    if (status === "ACTIVE" && currentOperator.status !== "ACTIVE") {
      const [application, owner] = await Promise.all([
        prisma.operatorApplication.findUnique({
          where: { operatorId: id },
          select: { status: true },
        }),
        prisma.user.findFirst({
          where: { operatorId: id, role: "NORMAL_SELLER", operatorAccessLevel: "OWNER" },
          select: { id: true, name: true, email: true },
        }),
      ]);

      if (application && application.status !== "APPROVED" && owner) {
        const rawToken = crypto.randomBytes(32).toString("hex");
        await prisma.passwordSetupToken.deleteMany({ where: { userId: owner.id } });
        await prisma.passwordSetupToken.create({
          data: {
            tokenHash: hashSetupToken(rawToken),
            userId: owner.id,
            expiresAt: new Date(Date.now() + SETUP_TOKEN_EXPIRY_MS),
          },
        });
        await prisma.user.update({ where: { id: owner.id }, data: { operatorUserStatus: "ACTIVE" } });

        const setupUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/setup-password?token=${rawToken}`;
        const emailResult = await sendEmail({
          to: owner.email,
          subject: "Your operator account is ready",
          type: "OPERATOR_ACCOUNT_APPROVED",
          relatedEntityType: "Operator",
          relatedEntityId: id,
          userId: owner.id,
          text: `Your operator account has been activated. Set your password here: ${setupUrl}`,
          html: `<p>Hello ${owner.name},</p><p>Your operator account has been activated.</p><p><a href="${setupUrl}">Set up your password</a>. This link expires in 24 hours.</p>`,
        });
        emailStatus = emailResult.skipped ? "SKIPPED" : emailResult.sent ? "SENT" : "FAILED";
      }
    }

    res.json({
      ...operator,
      ...(emailStatus ? {
        emailStatus,
        message: emailStatus === "SENT"
          ? "Company activated and password setup email sent to the owner."
          : `Company activated, but the password setup email was ${emailStatus.toLowerCase()}. Check email configuration and email logs.`,
      } : {}),
    });
  } catch (err) {
    next(err);
  }
}

// update operators user status (ACTIVE, SUSPENDED)
export async function updateOperatorUserStatus(req, res, next) {
  try {
    const operatorId = parseId(req.params.operatorId, "operator id");
    const userId = parseId(req.params.userId, "user id");

    const nextStatus = req.body.operatorUserStatus || req.body.status;
    const reason = String(req.body.reason || "").trim();

    if (!["ACTIVE", "SUSPENDED"].includes(nextStatus)) {
      return res.status(400).json({
        message: "Invalid operator user status",
      });
    }

    if (reason.length < 5) {
      return res.status(400).json({ message: "A status change reason of at least 5 characters is required." });
    }

    const user = await prisma.user.findFirst({
      where: {
        id: userId,
        operatorId,
        role: "NORMAL_SELLER",
      },
    });

    if (!user) {
      return res.status(404).json({
        message: "Operator user not found",
      });
    }

    if (
      user.operatorAccessLevel === "OWNER" &&
      nextStatus === "SUSPENDED"
    ) {
      const activeOwnerCount = await prisma.user.count({
        where: {
          operatorId,
          role: "NORMAL_SELLER",
          operatorAccessLevel: "OWNER",
          operatorUserStatus: "ACTIVE",
          id: {
            not: userId,
          },
        },
      });

      if (activeOwnerCount === 0) {
        return res.status(400).json({
          message:
            "Cannot suspend the only active OWNER account for this company.",
        });
      }
    }

    const updatedUser = await prisma.user.update({
      where: {
        id: userId,
      },
      data: {
        operatorUserStatus: nextStatus,
      },
      select: {
        id: true,
        userCode: true,
        name: true,
        email: true,
        role: true,
        operatorAccessLevel: true,
        operatorUserStatus: true,
        operatorId: true,
        createdAt: true,
      },
    });

    if (nextStatus === "SUSPENDED") {
      await prisma.refreshToken.deleteMany({
        where: {
          userId,
        },
      });
    }

    await prisma.auditLog.create({
      data: {
        userId: req.user?.id || null,
        action: "OPERATOR_USER_STATUS_UPDATED",
        entityType: "User",
        entityId: String(userId),
        details: {
          operatorId,
          operatorUserStatus: nextStatus,
          reason,
        },
      },
    });

    res.json({
      message: "Operator user status updated successfully",
      user: updatedUser,
    });
  } catch (err) {
    next(err);
  }
}

export async function deleteOperatorUser(req, res, next) {
  try {
    const operatorId = parseId(req.params.operatorId, "operator id");
    const userId = parseId(req.params.userId, "user id");

    const user = await prisma.user.findFirst({
      where: {
        id: userId,
        operatorId,
        role: "NORMAL_SELLER",
      },
    });

    if (!user) {
      return res.status(404).json({
        message: "Operator user not found",
      });
    }

    if (user.operatorAccessLevel === "OWNER") {
      const ownerCount = await prisma.user.count({
        where: {
          operatorId,
          role: "NORMAL_SELLER",
          operatorAccessLevel: "OWNER",
        },
      });

      if (ownerCount <= 1) {
        return res.status(400).json({
          message: "Cannot delete the only OWNER account for this company.",
        });
      }
    }

    await prisma.refreshToken.deleteMany({
      where: {
        userId,
      },
    });

    await prisma.notification.deleteMany({
      where: {
        userId,
      },
    });

    await prisma.user.delete({
      where: {
        id: userId,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user?.id || null,
        action: "OPERATOR_USER_DELETED",
        entityType: "User",
        entityId: String(userId),
        details: {
          operatorId,
          deletedEmail: user.email,
          accessLevel: user.operatorAccessLevel,
        },
      },
    });

    res.json({
      message: "Operator user deleted successfully",
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Normal Seller dashboard
 */
export async function getOperatorDashboard(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    await autoCompletePaidBookings(req);

    const where = bookingWhere(req);

    const [allBookings, recentBookings, notifications, operator] = await Promise.all([
      prisma.booking.findMany({
        where,
        include: {
          payment: true,
        },
      }),
      prisma.booking.findMany({
        where,
        include: includeBookingRelations(),
        orderBy: { createdAt: "desc" },
        take: 8,
      }),
      prisma.notification.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: "desc" },
        take: 6,
      }),
      req.user.operatorId
        ? prisma.operator.findUnique({
            where: {
              id: req.user.operatorId,
            },

            select: {
              id: true,
              companyName: true,
              status: true,

              subscriptionPlan: true,
              subscriptionStartedAt: true,
              subscriptionEndsAt: true,
              subscriptionStatus: true,
              subscriptionPaidUntil: true,
              subscriptionSuspendedAt: true,
              subscriptionSuspensionReason: true,
              subscriptionSuspensionCause: true,
              lastActivityAt: true,
              inactivityGraceStartedAt: true,

              createdAt: true,

              stripeAccountId: true,
              stripeOnboardingStatus: true,
              stripeRequirements: true,

              subscriptionUpgradeRequests: {
                where: {
                  status: "PENDING",
                },

                orderBy: {
                  createdAt: "desc",
                },

                take: 1,

                select: {
                  id: true,
                  currentPlan: true,
                  requestedPlan: true,
                  status: true,
                  note: true,
                  createdAt: true,
                },
              },
            },
          })
        : null,
    ]);

    let subscription = null;

if (operator) {
  const platformSettings =
    await getPlatformSettings();

  const plan =
    String(
      operator.subscriptionPlan ||
        "FREE"
    ).toUpperCase();

  const tier =
    platformSettings
      .subscriptionTiers?.[plan] ||
    {};

  const listingLimit =
    getListingLimit(
      plan,
      platformSettings
        .subscriptionTiers
    );

  const listingsUsed =
    await prisma.listing.count({
      where: {
        operatorId:
          operator.id,

        status:
          "PUBLISHED",
      },
    });


  // Existing operators created before
  let startedAt =
    operator.subscriptionStartedAt;

      let endsAt =
        operator.subscriptionEndsAt;

      const termDays =
        tier.termDays == null
          ? null
          : Number(
              tier.termDays
            );


      // Initialise the term only once.
      if (!startedAt) {
        startedAt =
          new Date();

        if (
          Number.isFinite(
            termDays
          ) &&
          termDays > 0
        ) {
          endsAt =
            new Date(
              startedAt.getTime() +
                termDays *
                  24 *
                  60 *
                  60 *
                  1000
            );
        }

        await prisma.operator.update({
          where: {
            id:
              operator.id,
          },

          data: {
            subscriptionStartedAt:
              startedAt,

            subscriptionEndsAt:
              endsAt,
          },
        });
      }


      subscription = {
        plan,

        label:
          tier.label ||
          plan,

        listingLimit,

        listingsUsed,

        remaining:
          Math.max(
            0,
            listingLimit -
              listingsUsed
          ),

        startedAt,

        endsAt,

        termDays,

        activityStatus:
          operator.status,

        // FR-SUB-002: suspended for an unpaid month until payment is recorded.
        status:
          operator.subscriptionStatus,

        paidUntil:
          operator.subscriptionPaidUntil,

        suspendedAt:
          operator.subscriptionSuspendedAt,

        suspensionReason:
          operator.subscriptionSuspensionReason,

        suspensionCause:
          operator.subscriptionSuspensionCause,

        // FR-SUB-004: set while the 14-day grace period before an inactivity
        // suspension is running; any action ends it.
        lastActivityAt:
          operator.lastActivityAt,

        inactivityGraceEndsAt:
          operator.inactivityGraceStartedAt
            ? new Date(
                operator.inactivityGraceStartedAt.getTime() +
                  INACTIVITY_GRACE_DAYS * 24 * 60 * 60 * 1000
              )
            : null,

        canRequestUpgrade:
          req.user
            .operatorAccessLevel ===
          "OWNER",

        pendingUpgradeRequest:
          operator
            .subscriptionUpgradeRequests?.[0] ||
          null,
      };
    }

    const paidBookings = allBookings.filter(
      (booking) =>
        booking.status === "PAID" ||
        booking.status === "COMPLETED" ||
        booking.payment?.status === "PAID"
    );

    const summary = {
      totalBookings: allBookings.length,
      pendingRequests: allBookings.filter((booking) => booking.status === "PENDING").length,
      paymentPending: allBookings.filter(
        (booking) =>
          booking.status === "PENDING_PAYMENT" ||
          booking.payment?.status === "UNPAID" ||
          booking.payment?.status === "PENDING_VERIFICATION"
      ).length,
      paidBookings: paidBookings.length,
      expiredBookings: allBookings.filter((booking) => booking.status === "OVERDUE").length,
      totalRevenue: paidBookings.reduce(
        (sum, booking) => sum + toNumber(booking.totalAmount),
        0
      ),
    };

    res.json({
      summary,

      subscription,

      recentBookings:
        recentBookings.map(
          mapBooking
        ),

      notifications,

      stripeConnect:
        operator &&
        req.user
          .operatorAccessLevel ===
          "OWNER"
          ? {
              configured: Boolean(
                operator.stripeAccountId
              ),

              onboardingStatus:
                operator.stripeOnboardingStatus,

              requirements:
                operator.stripeRequirements || {
                  currentlyDue: [],
                  pastDue: [],
                  pendingVerification: [],
                  errors: [],
                },
            }
          : null,
    });
  } catch (err) {
    next(err);
  }
}

export async function requestSubscriptionUpgrade(
  req,
  res,
  next
) {
  try {
    if (
      !req.user?.operatorId ||
      req.user?.operatorAccessLevel !==
        "OWNER"
    ) {
      return res.status(403).json({
        message:
          "Only the operator owner can request a subscription upgrade.",
      });
    }

    const requestedPlan =
      String(
        req.body.requestedPlan || ""
      ).toUpperCase();

    if (
      ![
        "BASIC",
        "PREMIUM",
      ].includes(requestedPlan)
    ) {
      return res.status(400).json({
        message:
          "Requested plan must be BASIC or PREMIUM.",
      });
    }

    const operator =
      await prisma.operator.findUnique({
        where: {
          id: req.user.operatorId,
        },

        select: {
          id: true,
          companyName: true,
          subscriptionPlan: true,

          subscriptionUpgradeRequests: {
            where: {
              status: "PENDING",
            },

            take: 1,
          },
        },
      });

    if (!operator) {
      return res.status(404).json({
        message:
          "Operator not found.",
      });
    }

    const currentPlan =
      String(
        operator.subscriptionPlan
      ).toUpperCase();

    const planLevel = {
      FREE: 1,
      BASIC: 2,
      PREMIUM: 3,
    };

    if (
      planLevel[requestedPlan] <=
      planLevel[currentPlan]
    ) {
      return res.status(400).json({
        message:
          "Requested plan must be higher than your current plan.",
      });
    }

    if (
      operator
        .subscriptionUpgradeRequests
        .length > 0
    ) {
      return res.status(409).json({
        message:
          "You already have a pending upgrade request.",
      });
    }

    const request =
      await prisma
        .subscriptionUpgradeRequest
        .create({
          data: {
            operatorId:
              operator.id,

            currentPlan,

            requestedPlan,

            status:
              "PENDING",
          },
        });

    await createAuditLog({
      req,

      action:
        "SUBSCRIPTION_UPGRADE_REQUESTED",

      entityType:
        "SubscriptionUpgradeRequest",

      entityId:
        request.id,

      before: {
        subscriptionPlan:
          currentPlan,
      },

      after: {
        requestedPlan,
        status:
          "PENDING",
      },

      details: {
        operatorId:
          operator.id,

        companyName:
          operator.companyName,
      },
    });

    res.status(201).json({
      message:
        "Subscription upgrade request submitted successfully.",

      request,
    });
  } catch (err) {
    next(err);
  }
}

export async function getSubscriptionUpgradeRequests(
  req,
  res,
  next
) {
  try {
    const status = String(
      req.query.status || "PENDING"
    ).toUpperCase();

    const allowedStatuses = [
      "PENDING",
      "APPROVED",
      "REJECTED",
      "ALL",
    ];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        message:
          "Invalid upgrade request status.",
      });
    }

    const requests =
      await prisma.subscriptionUpgradeRequest.findMany({
        where:
          status === "ALL"
            ? {}
            : {
                status,
              },

        include: {
          operator: {
            select: {
              id: true,
              operatorCode: true,
              companyName: true,
              email: true,
              status: true,
              subscriptionPlan: true,
            },
          },
        },

        orderBy: {
          createdAt: "desc",
        },
      });

    res.json({
      requests,
    });
  } catch (err) {
    next(err);
  }
}

export async function reviewSubscriptionUpgradeRequest(
  req,
  res,
  next
) {
  try {
    const requestId = parseId(
      req.params.id,
      "subscription upgrade request id"
    );

    const decision = String(
      req.body.decision || ""
    ).toUpperCase();

    const note = String(
      req.body.note || ""
    ).trim();

    if (
      ![
        "APPROVED",
        "REJECTED",
      ].includes(decision)
    ) {
      return res.status(400).json({
        message:
          "Decision must be APPROVED or REJECTED.",
      });
    }

    const upgradeRequest =
      await prisma.subscriptionUpgradeRequest.findUnique({
        where: {
          id: requestId,
        },

        include: {
          operator: true,
        },
      });

    if (!upgradeRequest) {
      return res.status(404).json({
        message:
          "Subscription upgrade request not found.",
      });
    }

    if (
      upgradeRequest.status !==
      "PENDING"
    ) {
      return res.status(409).json({
        message:
          "This upgrade request has already been reviewed.",
      });
    }

    const platformSettings =
      await getPlatformSettings();

    const requestedPlan =
      upgradeRequest.requestedPlan;

    const tier =
      platformSettings
        .subscriptionTiers?.[
          requestedPlan
        ] || {};

    const now = new Date();

    const termDays =
      tier.termDays == null
        ? null
        : Number(
            tier.termDays
          );

    let subscriptionEndsAt =
      null;

    if (
      decision === "APPROVED" &&
      Number.isFinite(termDays) &&
      termDays > 0
    ) {
      subscriptionEndsAt =
        new Date(
          now.getTime() +
            termDays *
              24 *
              60 *
              60 *
              1000
        );
    }

    const result =
      await prisma.$transaction(
        async (tx) => {
          const currentRequest =
            await tx
              .subscriptionUpgradeRequest
              .findUnique({
                where: {
                  id: requestId,
                },
              });

          if (
            !currentRequest ||
            currentRequest.status !==
              "PENDING"
          ) {
            const error =
              new Error(
                "This upgrade request has already been reviewed."
              );

            error.statusCode = 409;

            throw error;
          }

          let operator =
            upgradeRequest.operator;

          if (
            decision ===
            "APPROVED"
          ) {
            operator =
              await tx.operator.update({
                where: {
                  id:
                    upgradeRequest.operatorId,
                },

                data: {
                  subscriptionPlan:
                    requestedPlan,

                  subscriptionStartedAt:
                    now,

                  subscriptionEndsAt,
                },
              });
          }

          const reviewedRequest =
            await tx
              .subscriptionUpgradeRequest
              .update({
                where: {
                  id: requestId,
                },

                data: {
                  status:
                    decision,

                  reviewedAt:
                    now,

                  note:
                    note || null,
                },
              });

          return {
            operator,
            request:
              reviewedRequest,
          };
        }
      );

    await createAuditLog({
      req,

      action:
        decision === "APPROVED"
          ? "SUBSCRIPTION_UPGRADE_APPROVED"
          : "SUBSCRIPTION_UPGRADE_REJECTED",

      entityType:
        "SubscriptionUpgradeRequest",

      entityId:
        requestId,

      before: {
        status: "PENDING",

        subscriptionPlan:
          upgradeRequest.operator
            .subscriptionPlan,
      },

      after: {
        status:
          decision,

        subscriptionPlan:
          result.operator
            .subscriptionPlan,
      },

      details: {
        operatorId:
          upgradeRequest.operatorId,

        companyName:
          upgradeRequest.operator
            .companyName,

        requestedPlan,

        note:
          note || null,
      },
    });

    res.json({
      message:
        decision === "APPROVED"
          ? `${upgradeRequest.operator.companyName} subscription upgraded to ${requestedPlan}.`
          : `${upgradeRequest.operator.companyName} upgrade request rejected.`,

      request:
        result.request,

      operator:
        result.operator,
    });
  } catch (err) {
    next(err);
  }
}

export async function getOperatorBookings(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    await autoCompletePaidBookings(req);

    const { status, paymentStatus, q } = req.query;

    const where = {
      ...bookingWhere(req),
    };

    if (status && status !== "ALL") {
      where.status = status;
    }

    if (q) {
      const numericQuery = Number(q);
      const searchableFields = [
        { bookingCode: { contains: q, mode: "insensitive" } },
        { serviceName: { contains: q, mode: "insensitive" } },
        { serviceType: { contains: q, mode: "insensitive" } },
        { location: { contains: q, mode: "insensitive" } },
        {
          customer: {
            name: {
              contains: q,
              mode: "insensitive",
            },
          },
        },
        {
          customer: {
            email: {
              contains: q,
              mode: "insensitive",
            },
          },
        },
      ];

      if (Number.isInteger(numericQuery) && numericQuery > 0) {
        searchableFields.unshift({ id: numericQuery });
      }

      where.OR = searchableFields;
    }

    const finalWhere =
      paymentStatus && paymentStatus !== "ALL"
        ? {
            ...where,
            payment: {
              is: {
                status: paymentStatus,
              },
            },
          }
        : where;

    const bookings = await prisma.booking.findMany({
      where: finalWhere,
      include: includeBookingRelations(),
      orderBy: { createdAt: "desc" },
    });

    res.json({
      bookings: bookings.map(mapBooking),
    });
  } catch (err) {
    next(err);
  }
}

export async function getOperatorBookingById(req, res, next) {
  try {
    const booking = await findOperatorBooking(req, req.params.id);

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    // The customer's profile picture, for this page only: it can be a large
    // data URL, so the shared booking include (used by lists) leaves it out.
    // The booking is already scoped to this operator.
    if (booking.customer?.id) {
      const profile = await prisma.user.findUnique({
        where: { id: booking.customer.id },
        select: { profileImageUrl: true },
      });
      booking.customer.profileImageUrl = safeProfileImage(profile?.profileImageUrl);
    }

    const timeline = await prisma.auditLog.findMany({
      where: {
        entityType: "Booking",
        entityId: String(booking.id),
      },
      orderBy: { createdAt: "asc" },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            role: true,
          },
        },
      },
    });

    res.json({
      booking: mapBooking(booking),
      timeline,
    });
  } catch (err) {
    next(err);
  }
}

export async function acceptBooking(req, res, next) {
  try {
    const booking = await findOperatorBooking(req, req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    // Operators accept requests only. A suggested alternative is accepted by
    // the customer (customer_controller.acceptAlternativeBooking).
    if (booking.status !== "PENDING") {
      const error = new Error("Only pending requests can be accepted.");
      error.statusCode = 409;
      error.appCode = "BOOKING_NOT_PENDING";
      throw error;
    }

    const { booking: updatedBooking, payment, invoice } =
      await acceptBookingAndRequestPayment({
        booking,
        actorUserId: req.user.id,
        req,
        downPaymentPercent: req.body?.downPaymentPercent,
        downPaymentDueDate: req.body?.downPaymentDueDate,
        finalPaymentDueDate: req.body?.finalPaymentDueDate,
      });

    res.json({
      booking: mapBooking(updatedBooking),
      payment: { ...payment, amount: toNumber(payment.amount) },
      invoice: { ...invoice, amount: toNumber(invoice.amount) },
    });
  } catch (err) {
    next(err);
  }
}

export async function rejectBooking(req, res, next) {
  try {
    const booking = await findOperatorBooking(
      req,
      req.params.id
    );

    if (!booking) {
      return res.status(404).json({
        message: "Booking not found",
      });
    }

    if (booking.status !== "PENDING") {
      return res.status(400).json({
        message:
          "Only pending bookings can be rejected.",
      });
    }

    const reason = String(
      req.body?.reason || ""
    ).trim();

    const updatedBooking = await prisma.$transaction(async (tx) => {
      await transitionBookingStatus({
        bookingId: booking.id,
        newStatus: "REJECTED",
        actorId: req.user.id,
        remark: reason || "Rejected by operator.",
        database: tx,
      });
      return tx.booking.findUnique({
        where: { id: booking.id },
        include: includeBookingRelations(),
      });
    });

    await createAuditLog({
      req,

      action: "BOOKING_REJECTED",

      entityType: "Booking",

      entityId: booking.id,

      before: {
        status: booking.status,
      },

      after: {
        status: updatedBooking.status,
      },

      details: {
        reason,
      },
    });

    await notifyCustomerBookingRejected({ booking: updatedBooking, reason });

    res.json({
      message: "Booking rejected successfully",
      booking: mapBooking(updatedBooking),
    });
  } catch (err) {
    next(err);
  }
}

export async function cancelOperatorBooking(req, res, next) {
  try {
    const booking = await findOperatorBooking(req, req.params.id);
    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    // The refund policy decides the money, so the operator gives only a reason:
    // a customer is refunded everything on a booking that is not overdue.
    const result = await cancelBooking({
      bookingId: booking.id,
      canceller: CANCELLERS.OPERATOR,
      operatorId: booking.operatorId,
      actorId: req.user.id,
      reasonCode: req.body?.reasonCode,
      note: req.body?.note,
    });
    const updatedBooking = await findOperatorBooking(req, booking.id);

    res.json({
      booking: mapBooking(updatedBooking),
      refunds: result.refunds,
      refundTotal: result.quote.totalRefund,
      refundVia: result.refundVia,
      refundDeadline: result.refundDeadline,
    });
  } catch (err) {
    next(err);
  }
}

export async function bulkBookingAction(req, res, next) {
  try {
    const bookingIds = Array.isArray(req.body?.bookingIds)
      ? [...new Set(req.body.bookingIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
      : [];
    const action = String(req.body?.action || "").trim().toLowerCase();
    if (!bookingIds.length || !["accept", "reject", "alternative"].includes(action)) {
      return res.status(400).json({ message: "bookingIds and a valid action are required." });
    }
    const results = await Promise.all(bookingIds.map(async (id) => {
      try {
        const booking = await findOperatorBooking(req, id);
        if (!booking) throw Object.assign(new Error("Booking not found"), { statusCode: 404 });
        let updated;
        if (action === "accept") {
          ({ booking: updated } = await acceptBookingAndRequestPayment({
            booking, actorUserId: req.user.id, req,
            downPaymentPercent: req.body?.downPaymentPercent,
            downPaymentDueDate: req.body?.downPaymentDueDate,
            finalPaymentDueDate: req.body?.finalPaymentDueDate,
          }));
        } else {
          const note = String(req.body?.reason || (action === "reject" ? "Rejected by operator." : "")).trim();
          if (action === "alternative" && !note) throw Object.assign(new Error("A reason is required for an alternative proposal."), { statusCode: 400 });
          updated = await prisma.$transaction(async (tx) => {
            await transitionBookingStatus({
              bookingId: id,
              newStatus: action === "reject" ? "REJECTED" : "ALTERNATIVE_SUGGESTED",
              actorId: req.user.id,
              remark: note,
              database: tx,
              extraData: action === "alternative" ? {
                alternativeServiceName: req.body?.alternativeServiceName || null,
                alternativePrice: req.body?.alternativePrice == null ? null : Number(req.body.alternativePrice),
                alternativeReason: note,
                alternativeSuggestedAt: new Date(),
              } : {},
            });
            return tx.booking.findUnique({ where: { id }, include: includeBookingRelations() });
          });
          if (action === "reject") {
            await notifyCustomerBookingRejected({ booking: updated, reason: note });
          }
        }
        return { bookingId: id, ok: true, booking: mapBooking(updated) };
      } catch (error) {
        return { bookingId: id, ok: false, error: error.message, statusCode: error.statusCode || 400 };
      }
    }));
    res.json({ action, results, succeeded: results.filter((item) => item.ok).length, failed: results.filter((item) => !item.ok).length });
  } catch (err) {
    next(err);
  }
}


/**
 * International Driving Permit is required.
 */
export async function updateBookingPermitRequirement(
  req,
  res,
  next
) {
  try {
    const required = req.body?.required;
    const reason = String(req.body?.reason ?? "").trim();

    if (typeof required !== "boolean") {
      return res.status(400).json({
        message: "required must be true or false.",
      });
    }

    if (!reason || reason.length > 300) {
      return res.status(400).json({
        message:
          "A reason between 1 and 300 characters is required.",
      });
    }

    // Enforce the existing operator/company scope.
    const booking = await findOperatorBooking(
      req,
      req.params.id
    );

    if (!booking) {
      return res.status(404).json({
        message: "Booking not found.",
      });
    }

    if (booking.serviceType !== "CAR_RENTAL") {
      return res.status(400).json({
        message:
          "IDP requirements apply only to car rental bookings.",
      });
    }

    const editableStatuses = [
      "PENDING",
      "ACCEPTED",
      "PENDING_PAYMENT",
      "CONFIRMED",
      "OVERDUE",
      "ALTERNATIVE_SUGGESTED",
      "PAID",
      "READY_FOR_PICKUP",
    ];

    const result = await prisma.$transaction(
      async (tx) => {
        // Serialize requirement updates for this booking.
        await tx.$queryRaw`
          SELECT id FROM "Booking"
          WHERE id = ${booking.id}
          FOR UPDATE
        `;

        const current = await tx.booking.findUnique({
          where: { id: booking.id },
        });

        if (
          !current ||
          !editableStatuses.includes(current.status)
        ) {
          const error = new Error(
            "Document requirements can no longer be changed for this booking."
          );
          error.statusCode = 409;
          throw error;
        }

        const details =
          current.bookingDetails &&
          typeof current.bookingDetails === "object" &&
          !Array.isArray(current.bookingDetails)
            ? current.bookingDetails
            : {};

        const previousRequired =
          isInternationalPermitRequired(current);

        // Preserve all existing contact, driver and
        // agreement details.
        const updatedDetails = {
          ...details,
          internationalPermitRequired: required,
          ...(previousRequired !== required
            ? { counterVerification: null }
            : {}),
        };

        await tx.booking.update({
          where: { id: current.id },
          data: {
            bookingDetails: updatedDetails,
          },
        });

        const updatedBooking = {
          ...current,
          bookingDetails: updatedDetails,
        };

        // A booking previously ready for pickup must
        // return to PAID if a newly required permit
        // has not been approved.
        if (
          current.status === "READY_FOR_PICKUP" &&
          !(await isPermitSatisfied(updatedBooking, tx))
        ) {
          await transitionBookingStatus({
            bookingId: current.id,
            newStatus: "PAID",
            actorId: req.user.id,
            remark:
              "International permit verification required before handover.",
            database: tx,
          });
        }

        // Re-evaluate readiness when requirements
        // change on a fully paid booking.
        if (current.status === "PAID") {
          await promoteToReadyForPickup({
            bookingId: current.id,
            actorId: req.user.id,
            remark:
              "All required driving documents verified.",
            database: tx,
          });
        }

        await tx.auditLog.create({
          data: {
            userId: req.user.id,
            action: "BOOKING_IDP_REQUIREMENT_UPDATED",
            entityType: "Booking",
            entityId: String(current.id),
            details: {
              previousRequired,
              required,
              reason,
            },
          },
        });

        return {
          required,
          previousRequired,
        };
      }
    );

    const refreshed = await findOperatorBooking(
      req,
      booking.id
    );

    return res.json({
      message: "Document requirement updated.",
      internationalPermitRequired: result.required,
      booking: mapBooking(refreshed),
    });
  } catch (error) {
    next(error);
  }
}


/**
 * Requirement 7: Physical counter verification.
 * Records the staff member, time and checks performed.
 */
export async function verifyBookingAtCounter(req, res, next) {
  try {
    const {
      identityMatched,
      licenceSighted,
      permitSighted,
    } = req.body ?? {};

    if (
      identityMatched !== true ||
      licenceSighted !== true ||
      typeof permitSighted !== "boolean"
    ) {
      return res.status(400).json({
        message:
          "Confirm the driver's identity and physical driving licence, and provide the IDP check.",
      });
    }

    const booking = await findOperatorBooking(
      req,
      req.params.id
    );

    if (!booking) {
      return res.status(404).json({
        message: "Booking not found.",
      });
    }

    const result = await prisma.$transaction(
      async (tx) => {
        // Use the same booking lock as the Handover API.
        await tx.$queryRaw`
          SELECT id FROM "Booking"
          WHERE id = ${booking.id}
          FOR UPDATE
        `;

        const current = await tx.booking.findFirst({
          where: {
            id: booking.id,
            ...bookingWhere(req),
          },
          include: {
            payment: true,
          },
        });

        if (!current) {
          const error = new Error("Booking not found.");
          error.statusCode = 404;
          throw error;
        }

        if (
          current.serviceType !== "CAR_RENTAL" ||
          current.status !== "READY_FOR_PICKUP" ||
          current.payment?.status !== "PAID"
        ) {
          const error = new Error(
            "Counter verification is available only for fully paid car rentals ready for pickup."
          );
          error.statusCode = 409;
          throw error;
        }

        const licenceValid = await isLicenceSatisfied(
          current,
          tx
        );

        const permitValid = await isPermitSatisfied(
          current,
          tx
        );

        if (!licenceValid || !permitValid) {
          const error = new Error(
            "Online driving document verification is incomplete."
          );
          error.statusCode = 409;
          throw error;
        }

        const details =
          current.bookingDetails &&
          typeof current.bookingDetails === "object" &&
          !Array.isArray(current.bookingDetails)
            ? current.bookingDetails
            : {};

        // Same rule as the handover check (operator decision, else the
        // driver's licence country).
        const permitRequired = isInternationalPermitRequired(current);

        if (permitRequired && !permitSighted) {
          const error = new Error(
            "The physical International Driving Permit must be inspected."
          );
          error.statusCode = 400;
          throw error;
        }

        const counterVerification = {
          identityMatched: true,
          licenceSighted: true,
          permitSighted: permitRequired,
          permitRequired,
          verifiedById: req.user.id,
          verifiedAt: new Date().toISOString(),
        };

        await tx.booking.update({
          where: { id: current.id },
          data: {
            bookingDetails: {
              ...details,
              counterVerification,
            },
          },
        });

        await tx.auditLog.create({
          data: {
            userId: req.user.id,
            action: "BOOKING_COUNTER_VERIFIED",
            entityType: "Booking",
            entityId: String(current.id),
            details: {
              counterVerification,
              bookingCode: current.bookingCode,
            },
          },
        });

        return counterVerification;
      },
      {
        maxWait: 10000,
        timeout: 20000,
      }
    );

    return res.json({
      message: "Counter verification completed.",
      counterVerification: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function handoverBooking(req, res, next) {
  try {
    
const booking = await findOperatorBooking(
  req,
  req.params.id
);

if (!booking) {
  return res.status(404).json({
    message: "Booking not found.",
  });
}

// Check all handover conditions inside one transaction.
const updatedBooking = await prisma.$transaction(
  async (tx) => {
    // Lock the booking against simultaneous
    // IDP requirement changes.
    await tx.$queryRaw`
      SELECT id FROM "Booking"
      WHERE id = ${booking.id}
      FOR UPDATE
    `;

    // Reload current data inside the transaction.
    const current = await tx.booking.findFirst({
      where: {
        id: booking.id,
        ...bookingWhere(req),
      },
      include: includeBookingRelations(),
    });

    if (!current) {
      const error = new Error("Booking not found.");
      error.statusCode = 404;
      throw error;
    }

    if (current.status === "IN_PROGRESS") {
      const error = new Error(
        "This booking has already been handed over."
      );
      error.statusCode = 409;
      throw error;
    }

    // Verify actual payment record.
    if (current.payment?.status !== "PAID") {
      const error = new Error(
        "Full payment is required before handover."
      );
      error.statusCode = 409;
      throw error;
    }

    if (current.status !== "READY_FOR_PICKUP") {
      const error = new Error(
        "Booking is not ready for vehicle pickup."
      );
      error.statusCode = 409;
      throw error;
    }

    // Driving licence verification.
    if (!(await isLicenceSatisfied(current, tx))) {
      const error = new Error(
        "Driving licence verification is required."
      );
      error.statusCode = 409;
      throw error;
    }

    // International Driving Permit verification.
    if (!(await isPermitSatisfied(current, tx))) {
      const error = new Error(
        "International Driving Permit verification is required before handover."
      );
      error.statusCode = 409;
      throw error;
    }


    // Requirement 7: Counter verification is mandatory
    // for car rentals before physical handover.
    if (current.serviceType === "CAR_RENTAL") {
      const details =
        current.bookingDetails &&
        typeof current.bookingDetails === "object" &&
        !Array.isArray(current.bookingDetails)
          ? current.bookingDetails
          : {};

      const counter = details.counterVerification;

      const permitRequired = isInternationalPermitRequired(current);

      const counterComplete =
        counter?.identityMatched === true &&
        counter?.licenceSighted === true &&
        Boolean(counter?.verifiedById) &&
        Boolean(counter?.verifiedAt) &&
        counter?.permitRequired === permitRequired &&
        (!permitRequired || counter?.permitSighted === true);

      if (!counterComplete) {
        const error = new Error(
          "Complete physical counter verification before vehicle handover."
        );
        error.statusCode = 409;
        throw error;
      }
    }

    // All conditions satisfied.
    await transitionBookingStatus({
      bookingId: current.id,
      newStatus: "IN_PROGRESS",
      actorId: req.user.id,
      remark: "Vehicle handed over to customer.",
      database: tx,
    });

    return tx.booking.findUnique({
      where: { id: current.id },
      include: includeBookingRelations(),
    });
  },
  {
    maxWait: 10000,
    timeout: 20000,
  }
);

    await createAuditLog({
      req,
      action: "BOOKING_HANDED_OVER",
      entityType: "Booking",
      entityId: booking.id,

      details: {
        previousStatus: booking.status,
        status: "IN_PROGRESS",
        handedOverAt: new Date(),
      },
    });

    const customerUrl = `${
      process.env.FRONTEND_URL ||
      "http://localhost:5173"
    }/customer/bookings/${booking.id}`;

    const config =
      await getOperatorEmailConfig(
        updatedBooking.operatorId
      );

    await createCustomerNotification({
      booking: updatedBooking,

      title: "Booking in progress",

      message: `Your booking ${
        updatedBooking.bookingCode ||
        updatedBooking.id
      } has been handed over and is now in progress.`,

      type: "BOOKING_HANDED_OVER",

      emailSubject: `Booking In Progress - ${
        updatedBooking.bookingCode ||
        updatedBooking.id
      }`,

      emailHtml: bookingStatusTemplate({
        booking: updatedBooking,
        status: "IN_PROGRESS",
        customerUrl,
        emailFooterText:
          config?.emailFooterText,
      }),
    });

    res.json({
      message:
        "Booking handed over successfully",
      booking: mapBooking(updatedBooking),
    });
  } catch (err) {
    next(err);
  }
}

export async function returnBooking(
  req,
  res,
  next
) {
  try {
    const booking =
      await findOperatorBooking(
        req,
        req.params.id
      );

    if (!booking) {
      return res.status(404).json({
        message:
          "Booking not found",
      });
    }

    if (
      booking.status !==
      "IN_PROGRESS"
    ) {
      return res.status(400).json({
        message:
          "Only an in-progress booking can be returned.",
      });
    }

    if (!booking.returnDate) {
      return res.status(400).json({
        message:
          "This booking does not have a scheduled return time.",
      });
    }

    // Operator can submit the actual
    // return time. If omitted, use now.
    const actualReturnedAt =
      req.body?.actualReturnedAt
        ? parseMalaysiaLocalDateTime(
            req.body.actualReturnedAt
          )
        : new Date();

    if (
      !actualReturnedAt ||
      Number.isNaN(
        actualReturnedAt.getTime()
      )
    )
    
    {
      return res.status(400).json({
        message:
          "Actual return time is invalid.",
      });
    }

    const scheduledReturn =
      new Date(
        booking.returnDate
      );

    // Do not accept an actual return
    // before the vehicle was handed over.
    if (
      booking.pickedUpAt &&
      actualReturnedAt <
        new Date(
          booking.pickedUpAt
        )
    ) {
      return res.status(400).json({
        message:
          "Actual return time cannot be earlier than the handover time.",
      });
    }

    const lateMilliseconds =
      Math.max(
        0,
        actualReturnedAt.getTime() -
          scheduledReturn.getTime()
      );

    // Any started late hour is charged
    // as one whole hour.
    const lateReturnHours =
      lateMilliseconds > 0
        ? Math.ceil(
            lateMilliseconds /
              (60 * 60 * 1000)
          )
        : 0;

    let hourlyRate = 0;

    if (lateReturnHours > 0) {
      const snapshotHourlySen =
        Number(
          booking.pricingSnapshot
            ?.rateCard
            ?.hourlySen || 0
        );

      // Prefer the hourly rate that was
      // quoted when the booking was created.
      if (snapshotHourlySen > 0) {
        hourlyRate =
          snapshotHourlySen / 100;
      } else {
        // Fallback for older bookings that
        // do not have a pricing snapshot.
        if (!booking.listingId) {
          return res.status(400).json({
            message:
              "Cannot calculate the late return charge because this booking has no vehicle listing.",
          });
        }

        const listing =
          await prisma.listing.findUnique({
            where: {
              id: booking.listingId,
            },

            select: {
              hourlyRate: true,
            },
          });

        hourlyRate =
          Number(
            listing?.hourlyRate || 0
          );
      }

      if (
        !Number.isFinite(hourlyRate) ||
        hourlyRate <= 0
      ) {
        return res.status(400).json({
          message:
            "This booking does not have a valid hourly rate for late-return charging.",
        });
      }
    }

    const lateReturnCharge =
      Number(
        (
          lateReturnHours *
          hourlyRate
        ).toFixed(2)
      );

    const counterPaymentReceived =
      req.body
        ?.counterPaymentReceived ===
      true;

    if (
      lateReturnCharge > 0 &&
      !counterPaymentReceived
    ) {
      return res.status(400).json({
        message:
          "Confirm that the late return charge has been paid at the counter before completing the return.",
      });
    }

    const now =
      new Date();

    const updatedBooking =
      await prisma.$transaction(
        async (tx) => {
          await transitionBookingStatus({
            bookingId:
              booking.id,

            newStatus:
              "COMPLETED",

            actorId:
              req.user.id,

            remark:
              lateReturnHours > 0
                ? `Vehicle returned ${lateReturnHours} chargeable hour(s) late.`
                : "Vehicle returned on time.",

            extraData: {
              returnedAt:
                actualReturnedAt,

              serviceResolvedAt:
                now,

              lateReturnHours,

              lateReturnCharge,

              lateReturnPaidAt:
                lateReturnCharge > 0 &&
                counterPaymentReceived
                  ? now
                  : null,
            },

            database:
              tx,
          });

          return tx.booking.findUnique({
            where: {
              id: booking.id,
            },

            include:
              includeBookingRelations(),
          });
        }
      );

    await createAuditLog({
      req,

      action:
        "BOOKING_RETURN_COMPLETED",

      entityType:
        "Booking",

      entityId:
        booking.id,

      details: {
        previousStatus:
          booking.status,

        status:
          "COMPLETED",

        scheduledReturnAt:
          scheduledReturn,

        actualReturnedAt,

        lateReturnHours,

        hourlyRate,

        lateReturnCharge,

        paymentMethod:
          lateReturnCharge > 0
            ? "PAY_AT_COUNTER"
            : null,

        counterPaymentReceived:
          lateReturnCharge > 0
            ? counterPaymentReceived
            : null,
      },
    });

    const customerUrl = `${
      process.env.FRONTEND_URL ||
      "http://localhost:5173"
    }/customer/bookings/${
      booking.id
    }`;

    const config =
      await getOperatorEmailConfig(
        updatedBooking.operatorId
      );

    const lateMessage =
      lateReturnCharge > 0
        ? ` A late return charge of RM${lateReturnCharge.toFixed(
            2
          )} was recorded and is paid at the counter.`
        : "";

    await createCustomerNotification({
      booking:
        updatedBooking,

      title:
        "Booking completed",

      message:
        `Your booking ${
          updatedBooking.bookingCode ||
          updatedBooking.id
        } has been returned and completed.${lateMessage}`,

      type:
        "BOOKING_COMPLETED",

      emailSubject:
        `Booking Completed - ${
          updatedBooking.bookingCode ||
          updatedBooking.id
        }`,

      emailHtml:
        bookingStatusTemplate({
          booking:
            updatedBooking,

          status:
            "COMPLETED",

          customerUrl,

          bookingCompletedEmailText:
            config
              ?.bookingCompletedEmailText,

          emailFooterText:
            config
              ?.emailFooterText,
        }),
    });

    res.json({
      message:
        "Booking return completed successfully",

      booking:
        mapBooking(
          updatedBooking
        ),

      returnSummary: {
        scheduledReturnAt:
          scheduledReturn,

        actualReturnedAt,

        late:
          lateReturnHours > 0,

        lateReturnHours,

        hourlyRate,

        lateReturnCharge,

        paymentMethod:
          lateReturnCharge > 0
            ? "PAY_AT_COUNTER"
            : null,

        counterPaymentReceived:
          lateReturnCharge > 0
            ? Boolean(
                updatedBooking
                  .lateReturnPaidAt
              )
            : null,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function confirmBooking(req, res, next) {
  try {
    const booking = await findOperatorBooking(req, req.params.id);

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (booking.status !== "PAID" && booking.payment?.status !== "PAID") {
      return res.status(400).json({
        message: "Only paid bookings can be confirmed/completed.",
      });
    }

    if (["COMPLETED", "NO_SHOW"].includes(booking.status)) {
      return res.status(400).json({
        message: "This booking is already resolved.",
      });
    }

    const updatedBooking = await prisma.$transaction(async (tx) => {
      await transitionBookingStatus({
        bookingId: booking.id,
        newStatus: "COMPLETED",
        actorId: req.user.id,
        remark: String(req.body?.remark || "Operator confirmed service completion."),
        extraData: { serviceResolvedAt: new Date() },
        database: tx,
      });
      return tx.booking.findUnique({ where: { id: booking.id }, include: includeBookingRelations() });
    });

    await createAuditLog({
      req,
      action: "BOOKING_CONFIRMED",
      entityType: "Booking",
      entityId: booking.id,
      details: {
        previousStatus: booking.status,
        status: "COMPLETED",
      },
    });

    const customerUrl = `${
      process.env.FRONTEND_URL || "http://localhost:5173"
    }/customer/bookings/${booking.id}`;

    const config = await getOperatorEmailConfig(updatedBooking.operatorId);

    await createCustomerNotification({
      booking: updatedBooking,
      title: "Booking completed",
      message: `Your booking ${
        booking.bookingCode || booking.id
      } has been completed.`,
      type: "BOOKING_COMPLETED",
      emailSubject: `Booking Completed - ${booking.bookingCode || booking.id}`,
      emailHtml: bookingStatusTemplate({
        booking: updatedBooking,
        status: "COMPLETED",
        customerUrl,
        bookingCompletedEmailText: config?.bookingCompletedEmailText,
        emailFooterText: config?.emailFooterText,
      }),
    });

    res.json({
      booking: mapBooking(updatedBooking),
    });
  } catch (err) {
    next(err);
  }
}

export async function markBookingNoShow(req, res, next) {
  try {
    const booking = await findOperatorBooking(req, req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    const remark = typeof req.body?.remark === "string" ? req.body.remark.trim() : "";
    if (!remark) {
      return res.status(400).json({ message: "A remark is required when marking a booking as no-show." });
    }

    const now = new Date();
    const scheduledPickup = booking.pickupDate || booking.bookingDate;
    const config = await getOperatorEmailConfig(booking.operatorId);
    const noShowWindowHours = Number(config?.noShowWindowHours ?? 24);
    const windowEnd = scheduledPickup
      ? new Date(new Date(scheduledPickup).getTime() + noShowWindowHours * 60 * 60 * 1000)
      : null;
    if (!scheduledPickup || now < new Date(scheduledPickup) || now > windowEnd) {
      return res.status(400).json({ message: `A booking can only be marked no-show between service start and ${noShowWindowHours} hours after it.` });
    }

    const payment = booking.payment;
    const fullyPaid = payment?.status === "PAID";
    const depositPaid = payment?.downPaymentStatus === "PAID";
    if (!fullyPaid && !depositPaid) {
      return res.status(400).json({ message: "Only fully paid or deposit-paid bookings can be marked as no-show." });
    }

    const updatedBooking = await prisma.$transaction(async (tx) => {
      const status = fullyPaid ? "NO_SHOW" : "NO_SHOW_UNPAID";
      await transitionBookingStatus({
        bookingId: booking.id,
        newStatus: status,
        actorId: req.user.id,
        remark,
        extraData: { noShowRemark: remark, serviceResolvedAt: now },
        database: tx,
      });
      if (status === "NO_SHOW_UNPAID") {
        await tx.paymentScheduleEntry.updateMany({
          where: { bookingId: booking.id, status: { in: ["DUE", "EXPIRED"] } },
          data: { status: "VOID", voidedAt: now },
        });
      }
      await recordCreditEvent({
        customerId: booking.customerId,
        bookingId: booking.id,
        eventKey: `no-show:${booking.id}`,
        eventType: "EXPIRED_BOOKING",
        actorUserId: req.user.id,
        reason: `No-show marked: ${remark}`,
        database: tx,
      });
      return tx.booking.findUnique({ where: { id: booking.id }, include: includeBookingRelations() });
    });

    res.json({ booking: mapBooking(updatedBooking) });
  } catch (err) {
    next(err);
  }
}

// ── Suggested alternative car (car bookings) ───────────────────────────────
// The operator picks one of their published listings; the server prices it.
// Host bookings keep the free-text suggestion below.

function alternativeDates(booking, body = {}) {
  return {
    pickupAt: body.alternativePickupDate
      ? parseMalaysiaLocalDateTime(body.alternativePickupDate)
      : booking.pickupDate,
    returnAt: body.alternativeReturnDate
      ? parseMalaysiaLocalDateTime(body.alternativeReturnDate)
      : booking.returnDate,
  };
}

// The operator's charges for requested places (Module 4), sent in ringgit as
// `pickupLocationCharge` and `dropoffLocationCharge`. Returns the amount in
// sen, 0 when none was sent, or NaN when it is not a valid amount (two
// decimal places at most), which the re-quote service turns into
// LOCATION_CHARGE_INVALID.
export function chargeSenFrom(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return 0;
  const text = String(raw).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return Number.NaN;
  return Math.round(Number(text) * 100);
}

export function locationChargesFrom(body = {}) {
  return {
    pickupChargeSen: chargeSenFrom(body.pickupLocationCharge),
    dropoffChargeSen: chargeSenFrom(body.dropoffLocationCharge),
  };
}

// The listing the offer is for: the chosen alternative car, or the booking's
// own car when only new dates and/or location charges are sent. Null when
// the body changes nothing.
export function offerListingId(booking, body = {}) {
  if (body.alternativeListingId) return body.alternativeListingId;
  const { pickupChargeSen, dropoffChargeSen } = locationChargesFrom(body);
  const { pickupAt, returnAt } = alternativeDates(booking, body);
  const changes =
    pickupChargeSen !== 0 || dropoffChargeSen !== 0 || datesChanged(booking, pickupAt, returnAt);
  return changes ? booking.listingId : null;
}

// What the operator's message must be for each kind of offer. A charge alone
// explains itself; another car or new dates need a reason.
export function offerReason(kind, rawReason) {
  const reason = String(rawReason || "").trim();
  if (reason) return reason;
  return kind === OFFER_KIND.LOCATION_CHARGE ? LOCATION_CHARGE_REASON : "";
}

// One line for the booking's status history and the customer notification.
function offerSummary(kind, snapshot, listing) {
  if (kind === OFFER_KIND.LOCATION_CHARGE) return `quoted ${locationChargeText(snapshot)}`;
  const charges = locationChargeText(snapshot);
  const extra = charges ? `, with ${charges}` : "";
  return kind === OFFER_KIND.NEW_DATES
    ? `suggested new dates${extra}`
    : `suggested ${listing.name} instead${extra}`;
}

// "RM 30 for pickup at X and RM 20 for drop-off at Y", from an offer snapshot.
function locationChargeText(snapshot) {
  const q = snapshot?.quote || {};
  const parts = [];
  const same = snapshot?.dropoffPoint?.id === "requested";
  if (q.pickupChargeSen) {
    parts.push(
      `RM ${fromSen(q.pickupChargeSen)} for ${same ? "pickup and return at" : "pickup at"} ${snapshot.requestedLocation}`
    );
  }
  if (q.dropoffChargeSen) {
    parts.push(`RM ${fromSen(q.dropoffChargeSen)} for drop-off at ${snapshot.requestedDropoffLocation}`);
  }
  return parts.join(" and ");
}

const LOCATION_CHARGE_REASON = "Charge for the requested location";

function mapAlternativeQuote(quote) {
  const listing = quote.listing;
  return {
    listing: listing
      ? {
          id: listing.id,
          name: listing.name,
          make: listing.vehicleMake ?? null,
          model: listing.vehicleModel ?? null,
          modelYear: listing.modelYear ?? null,
          transmission: listing.transmission ?? null,
          seats: listing.seats ?? null,
          branch: listing.branch ? { name: listing.branch.name } : null,
        }
      : null,
    pricing: quote.snapshot || null,
    kind: quote.snapshot?.quote?.kind ?? null,
    problems: quote.problems || [],
    pointsChanged: quote.pointsChanged ?? false,
    droppedAddons: quote.droppedAddons ?? [],
  };
}

function carAlternativeGuard(booking) {
  if (booking.status !== "PENDING") {
    return "An alternative car or location charge can only be sent while the request is waiting for your answer.";
  }
  if (booking.alternativeUsed) {
    return "You have already sent the customer an offer for this booking. Accept or reject it instead.";
  }
  return null;
}

// POST /operators/bookings/:id/alternative/options
// The operator's other published cars, each marked free or not for the dates.
export async function listAlternativeCarOptions(req, res, next) {
  try {
    const booking = await findOperatorBooking(req, req.params.id);

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (!isCarBooking(booking)) {
      return res.status(400).json({ message: "Alternative cars are only for car bookings." });
    }

    const blocked = carAlternativeGuard(booking);
    if (blocked) {
      return res.status(400).json({ message: blocked });
    }

    const { pickupAt, returnAt } = alternativeDates(booking, req.body);
    const options = await listAlternativeOptions({ booking, pickupAt, returnAt });

    res.json({ options });
  } catch (err) {
    next(err);
  }
}

// POST /operators/bookings/:id/alternative/quote
// Preview only: prices the chosen listing and dates, writes nothing.
export async function previewAlternativeQuote(req, res, next) {
  try {
    const booking = await findOperatorBooking(req, req.params.id);

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (!isCarBooking(booking)) {
      return res.status(400).json({ message: "Price previews are only for car bookings." });
    }

    const blocked = carAlternativeGuard(booking);
    if (blocked) {
      return res.status(400).json({ message: blocked });
    }

    const { pickupAt, returnAt } = alternativeDates(booking, req.body);
    const quote = await quoteAlternative({
      booking,
      listingId: offerListingId(booking, req.body),
      pickupAt,
      returnAt,
      ...locationChargesFrom(req.body),
    });

    res.json({ quote: mapAlternativeQuote(quote) });
  } catch (err) {
    next(err);
  }
}

async function suggestCarAlternative(req, res, booking) {
  const blocked = carAlternativeGuard(booking);
  if (blocked) {
    return res.status(400).json({ message: blocked });
  }

  const listingId = offerListingId(booking, req.body);
  const charges = locationChargesFrom(req.body);
  // The same dates the preview used: the operator's, else the booked ones.
  const { pickupAt, returnAt } = alternativeDates(booking, req.body);

  if (!listingId) {
    return res.status(400).json({
      message: "Choose what to change: a location charge, another car or new dates.",
    });
  }

  const reason = offerReason(offerKind(booking, listingId, pickupAt, returnAt), req.body?.reason);
  if (!reason) {
    return res.status(400).json({
      message: "Tell the customer why you're suggesting this.",
    });
  }

  // Quote again with the suggested car locked, then hand its stock to this
  // booking by moving it to ALTERNATIVE_SUGGESTED in the same transaction.
  // The quote alone is several sequential queries, so the transaction gets
  // the same room as the other long booking transactions; the booking is
  // reloaded for the response after it commits.
  const quote = await prisma.$transaction(async (tx) => {
    const fresh = await quoteAlternative({
      booking,
      listingId,
      pickupAt,
      returnAt,
      ...charges,
      db: tx,
      lock: true,
    });

    if (fresh.problems.length) {
      const [first] = fresh.problems;
      throw Object.assign(new Error(first.message), {
        statusCode: 409,
        appCode: first.code,
        details: { problems: fresh.problems },
      });
    }

    await transitionBookingStatus({
      bookingId: booking.id,
      newStatus: "ALTERNATIVE_SUGGESTED",
      actorId: req.user.id,
      remark: `Operator ${offerSummary(fresh.snapshot.quote.kind, fresh.snapshot, fresh.listing)}.`,
      database: tx,
      extraData: {
        alternativeListingId: fresh.listing.id,
        alternativePricingSnapshot: fresh.snapshot,
        alternativeServiceName: fresh.listing.name,
        alternativePrice: fromSen(fresh.snapshot.totalSen),
        alternativePickupDate: pickupAt,
        alternativeReturnDate: returnAt,
        alternativeReason: reason,
        alternativeSuggestedAt: new Date(),
        alternativeUsed: true,
      },
    });

    return fresh;
  }, { maxWait: 10000, timeout: 20000 });

  const updatedBooking = await prisma.booking.findUnique({
    where: { id: booking.id },
    include: includeBookingRelations(),
  });

  const kind = quote.snapshot.quote.kind;
  const isLocationCharge = kind === OFFER_KIND.LOCATION_CHARGE;

  // BNPLB-184: offering another car or new dates moves this booking's hold,
  // which can take the last car of the offered listing. A location charge
  // keeps the car and dates the booking already held.
  if (!isLocationCharge && quote.exhaustedDates?.length) {
    notifyStockExhausted({ booking: updatedBooking, listing: quote.listing, dates: quote.exhaustedDates }).catch(
      (err) => console.error("[offer] stock alert failed:", err.message)
    );
  }

  const details = {
    kind,
    alternativeListingId: quote.listing.id,
    alternativeServiceName: quote.listing.name,
    alternativePrice: fromSen(quote.snapshot.totalSen),
    alternativePickupDate: pickupAt,
    alternativeReturnDate: returnAt,
    pickupLocationCharge: fromSen(quote.snapshot.quote.pickupChargeSen || 0),
    dropoffLocationCharge: fromSen(quote.snapshot.quote.dropoffChargeSen || 0),
    pointsChanged: quote.pointsChanged,
    droppedAddons: quote.droppedAddons,
    reason,
  };

  await createAuditLog({
    req,
    action: isLocationCharge ? "LOCATION_CHARGE_QUOTED" : "ALTERNATIVE_SUGGESTED",
    entityType: "Booking",
    entityId: String(booking.id),
    details,
  });

  const customerUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/customer/bookings/${booking.id}`;
  const config = await getOperatorEmailConfig(updatedBooking.operatorId);

  const operatorName = updatedBooking.operator?.companyName || "The operator";
  const bookingRef = booking.bookingCode || booking.id;

  await createCustomerNotification(
    isLocationCharge
      ? {
          booking: updatedBooking,
          title: "Charge quoted for your requested location",
          message: `${operatorName} quoted ${locationChargeText(quote.snapshot)} for booking ${bookingRef}. Review the new total and accept or decline.`,
          type: "ALTERNATIVE_SUGGESTED",
          emailSubject: `Charge for Your Requested Location - ${bookingRef}`,
          emailHtml: locationChargeOfferTemplate({
            booking: updatedBooking,
            pricing: quote.snapshot,
            customerUrl,
            emailFooterText: config?.emailFooterText,
          }),
        }
      : {
          booking: updatedBooking,
          title: kind === OFFER_KIND.NEW_DATES ? "New dates suggested" : "Alternative car suggested",
          message: `${operatorName} ${offerSummary(kind, quote.snapshot, quote.listing)} for booking ${bookingRef}. Review the new price and accept or decline.`,
          type: "ALTERNATIVE_SUGGESTED",
          emailSubject: `${kind === OFFER_KIND.NEW_DATES ? "New Dates Suggested" : "Alternative Booking Suggested"} - ${bookingRef}`,
          emailHtml: alternativeSuggestionTemplate({
            booking: updatedBooking,
            customerUrl,
            introText: config?.alternativeSuggestedEmailText,
            emailFooterText: config?.emailFooterText,
          }),
        }
  );

  return res.json({
    booking: mapBooking(updatedBooking),
    alternative: details,
  });
}

export async function suggestAlternative(req, res, next) {
  try {
    const booking = await findOperatorBooking(req, req.params.id);

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    // Tours: accept or reject with a reason. Suggesting another tour or date
    // is not built yet, so the stock rules for it don't exist either.
    // Drivers: the job is tied to the customer's car booking, so there is no
    // other driver or date to offer. Reject with a reason instead.
    if (isDriverBooking(booking)) {
      return res.status(400).json({
        code: "ALTERNATIVE_NOT_FOR_DRIVERS",
        message: "Suggesting an alternative is not available for driver bookings. Reject with a reason instead.",
      });
    }

    if (isTourBooking(booking)) {
      return res.status(400).json({
        code: "ALTERNATIVE_NOT_FOR_TOURS",
        message: "Suggesting an alternative is not available for tour bookings. Reject with a reason instead.",
      });
    }

    if (booking.listingId) {
      return await suggestCarAlternative(req, res, booking);
    }

    const existingAlternative = await prisma.auditLog.findFirst({
      where: {
        entityType: "Booking",
        entityId: String(booking.id),
        action: "ALTERNATIVE_SUGGESTED",
      },
    });

    if (
      ["PAID", "COMPLETED", "REJECTED", "CANCELLED", "OVERDUE"].includes(
        booking.status
      ) ||
      booking.payment?.status === "PAID"
    ) {
      return res.status(400).json({
        message: `Alternative cannot be suggested when booking status is ${booking.status}.`,
      });
    }

    if (!["PENDING", "ACCEPTED", "PENDING_PAYMENT"].includes(booking.status)) {
      return res.status(400).json({
        message: `Alternative cannot be suggested when booking status is ${booking.status}.`,
      });
    }    

    if (existingAlternative) {
      return res.status(400).json({
        message: "Alternative can only be suggested once for this booking",
      });
    }

    const {
      alternativeServiceName,
      alternativePrice,
      alternativePickupDate,
      alternativeReturnDate,
      reason,
    } = req.body;

    if (!alternativeServiceName || !reason) {
      return res.status(400).json({
        message: "Alternative service name and reason are required",
      });
    }

    const parsedAlternativePickupDate = alternativePickupDate
      ? parseMalaysiaLocalDateTime(alternativePickupDate)
      : null;

    const parsedAlternativeReturnDate = alternativeReturnDate
      ? parseMalaysiaLocalDateTime(alternativeReturnDate)
      : null;

    const details = {
      alternativeServiceName,
      alternativePrice: alternativePrice ? Number(alternativePrice) : null,
      alternativePickupDate: parsedAlternativePickupDate,
      alternativeReturnDate: parsedAlternativeReturnDate,
      reason,
    };

    const updatedBooking = await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status: "ALTERNATIVE_SUGGESTED",
        alternativeServiceName,
        alternativePrice: alternativePrice ? Number(alternativePrice) : null,
        alternativePickupDate: alternativePickupDate
          ? parseMalaysiaLocalDateTime(alternativePickupDate)
          : null,
        alternativeReturnDate: alternativeReturnDate
          ? parseMalaysiaLocalDateTime(alternativeReturnDate)
          : null,
        alternativeReason: reason,
        alternativeSuggestedAt: new Date(),
        alternativeUsed: true,
      },
      include: includeBookingRelations(),
    });

    await createAuditLog({
      req,
      action: "ALTERNATIVE_SUGGESTED",
      entityType: "Booking",
      entityId: String(booking.id),
      details,
    });

    const customerUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/customer/bookings/${booking.id}`;

    const config = await getOperatorEmailConfig(updatedBooking.operatorId);

    await createCustomerNotification({
      booking: updatedBooking,
      title: "Alternative booking suggested",
      message: `An alternative option has been suggested for booking ${booking.bookingCode || booking.id}.`,
      type: "ALTERNATIVE_SUGGESTED",
      emailSubject: `Alternative Booking Suggested - ${booking.bookingCode || booking.id}`,
      emailHtml: alternativeSuggestionTemplate({
        booking: updatedBooking,
        customerUrl,
        introText: config?.alternativeSuggestedEmailText,
        emailFooterText: config?.emailFooterText,
      }),
    });

    res.json({
      booking: mapBooking(updatedBooking),
      alternative: details,
    });
  } catch (err) {
    next(err);
  }
}

export async function sendPaymentRequest(req, res, next) {
  try {
    const booking = await findOperatorBooking(req, req.params.id);

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (!["ACCEPTED", "PENDING_PAYMENT"].includes(booking.status)) {
      return res.status(400).json({
        message:
          "Payment deadline can only be updated after the booking is accepted.",
      });
    }

    if (booking.payment?.status === "PAID" || booking.status === "PAID") {
      return res.status(400).json({
        message: "Paid bookings cannot have their payment deadline updated.",
      });
    }

    const method = req.body?.method || booking.payment?.method || "PENDING";

    const paymentDeadline = await calculatePaymentDeadline(
      booking.operatorId,
      req.body?.paymentDeadline || null,
      booking.pickupDate
    );

    const payment = await prisma.payment.upsert({
      where: {
        bookingId: booking.id,
      },
      update: {
        amount: booking.totalAmount,
        method,
        status: "UNPAID",
      },
      create: {
        bookingId: booking.id,
        amount: booking.totalAmount,
        method,
        status: "UNPAID",
      },
    });

    const updatedBooking = await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status: "PENDING_PAYMENT",
        paymentDeadline,
      },
      include: includeBookingRelations(),
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: "PAYMENT_DEADLINE_UPDATED",
        entityType: "Booking",
        entityId: String(booking.id),
        details: {
          paymentId: payment.id,
          method,
          paymentDeadline,
          deadlineSource: req.body?.paymentDeadline ? "MANUAL" : "DEFAULT_CONFIG",
        },
      },
    });

    const customerPaymentUrl = `${
      process.env.FRONTEND_URL || "http://localhost:5173"
    }/customer/checkout/${booking.id}`;

    const config = await getOperatorEmailConfig(updatedBooking.operatorId);

    await notifyCustomerByBooking({
      booking: updatedBooking,
      title: "Payment deadline updated",
      message: `The payment deadline for booking ${
        updatedBooking.bookingCode || updatedBooking.id
      } has been updated.`,
      type: "PAYMENT_DEADLINE_UPDATED",
      emailSubject: `Payment Deadline Updated - ${
        updatedBooking.bookingCode || updatedBooking.id
      }`,
      emailHtml: paymentRequestTemplate({
        booking: updatedBooking,
        customerUrl: customerPaymentUrl,
        paymentInstructions: config?.manualPaymentNote,
        emailFooterText: config?.emailFooterText,
        title: "Payment Deadline Updated",
        intro: "The operator has changed the payment deadline for your booking. The new deadline is shown below.",
      }),
    });

    res.json({
      booking: mapBooking(updatedBooking),
      payment: {
        ...payment,
        amount: toNumber(payment.amount),
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Payment verification
 */
export async function getOperatorPaymentVerifications(req, res, next) {
  try {
    const payments = await prisma.payment.findMany({
      where: {
        booking: {
          is: bookingRelationWhere(req),
        },
      },
      include: {
        booking: {
          include: includeBookingRelations(),
        },
      },
      orderBy: { updatedAt: "desc" },
    });

    res.json({
      payments: payments.map((payment) => ({
        ...mapPayment(payment),
        booking: mapBooking(payment.booking),
      })),
    });
  } catch (err) {
    next(err);
  }
}

/*Getting Operator Payment for STRIPE DETAILS*/
async function loadOperatorSettlementReport(req) {
  const entries = await prisma.commissionLedgerEntry.findMany({
    where: { booking: { is: bookingWhere(req) } },
    include: {
      payment: {
        select: {
          status: true,
          method: true,
          paidAt: true,
          downPaymentPaidAt: true,
          finalPaymentPaidAt: true,
        },
      },
      booking: {
        select: {
          id: true,
          bookingCode: true,
          serviceName: true,
          status: true,
          customer: { select: { name: true, email: true } },
          operator: { select: { companyName: true } },
        },
      },
      payout: true,
    },
    orderBy: { createdAt: "desc" },
  });

  return buildOperatorSettlementReport(entries);
}

export async function getOperatorSettlements(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const report = await loadOperatorSettlementReport(req);
    res.json({
      platformFeePercent: Number((await getPlatformSettings()).commissionRate),
      ...report,
    });
  } catch (err) {
    next(err);
  }
}

export async function exportOperatorSettlementsCsv(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const report = await loadOperatorSettlementReport(req);
    const date = new Date().toISOString().slice(0, 10);
    res
      .set("Content-Type", "text/csv; charset=utf-8")
      .set("Content-Disposition", `attachment; filename="operator-settlements-${date}.csv"`)
      .send(createSettlementCsv(report.settlements));
  } catch (err) {
    next(err);
  }
}

export async function approvePayment(req, res, next) {
  try {
    const payment = await prisma.payment.findFirst({
      where: {
        id: parseId(req.params.id, "payment id"),
        booking: {
          is: bookingRelationWhere(req),
        },
      },
      include: {
        booking: {
          include: includeBookingRelations(),
        },
      },
    });

    if (!payment) {
      return res.status(404).json({ message: "Payment not found" });
    }

    if (payment.status === "PAID") {
      return res.status(400).json({
        message: "This payment has already been approved.",
      });
    }

    const paymentType =
      payment.downPaymentStatus === "PENDING_VERIFICATION" &&
      payment.finalPaymentStatus === "PENDING_VERIFICATION"
        ? PAYMENT_TYPES.FULL_PAYMENT
        : payment.downPaymentStatus === "PENDING_VERIFICATION"
          ? PAYMENT_TYPES.DOWN_PAYMENT
          : PAYMENT_TYPES.FINAL_PAYMENT;

    // A payment cannot be approved on a booking that has already ended; the
    // operator rejects the receipt and refunds the customer instead.
    if (TERMINAL_BOOKING_STATUSES.has(payment.booking.status)) {
      return res.status(409).json({
        message: `This booking is ${payment.booking.status.toLowerCase().replace(/_/g, " ")}, so its payment cannot be approved. Reject the receipt and refund the customer instead.`,
      });
    }

    const existingReceipt = await prisma.receipt.findUnique({
      where: {
        bookingId: payment.bookingId,
      },
    });

    // FR-OP-002: a DuitNow approval leaves the booking exactly where a Stripe
    // payment does: CONFIRMED after the down payment, PAID after the balance,
    // then READY_FOR_PICKUP once the licence is verified. Every write commits
    // together, and the status moves through transitionBookingStatus so the
    // transition is checked and written to the status history.
    const { updatedPayment, invoice, updatedBooking } = await prisma.$transaction(
      async (tx) => {
        const confirmedPayment = await tx.payment.update({
          where: { id: payment.id },
          data: getPaymentConfirmationData(
            payment,
            paymentType,
            `MANUAL-${payment.id}-${Date.now()}`
          ),
        });

        await recordSuccessfulPaymentEvents({
          customerId: payment.booking.customerId,
          bookingId: payment.bookingId,
          payment: confirmedPayment,
          previousPayment: payment,
          database: tx,
        });

        // Mark the schedule's payment entries paid, as the Stripe webhook
        // does, so the customer gets no reminder for money already paid.
        const dueEntries = await tx.paymentScheduleEntry.findMany({
          where: { bookingId: payment.bookingId, type: "PAYMENT", status: "DUE" },
        });
        const paidEntryIds = dueEntries
          .filter((entry) => isSchedulePaymentEntryPaid(entry, confirmedPayment))
          .map((entry) => entry.id);
        if (paidEntryIds.length) {
          await tx.paymentScheduleEntry.updateMany({
            where: { id: { in: paidEntryIds }, status: "DUE" },
            data: { status: "PAID", paidAt: new Date() },
          });
        }

        if (existingReceipt) {
          await tx.receipt.update({
            where: {
              bookingId: payment.bookingId,
            },
            data: {
              status: "APPROVED",
              verifiedAt: new Date(),
            },
          });
        }

        const paidInvoice = confirmedPayment.status === "PAID"
          ? await generateInvoiceForBooking(payment.bookingId, payment.amount, tx, { status: "PAID" })
          : null;

        // PAID once everything is paid, CONFIRMED once the down payment is.
        // Any other approval leaves the status alone: a booking never moves
        // backwards (the old code could send CONFIRMED back to
        // PENDING_PAYMENT).
        const nextStatus = confirmedPayment.status === "PAID"
          ? "PAID"
          : confirmedPayment.downPaymentStatus === "PAID" &&
              paymentType === PAYMENT_TYPES.DOWN_PAYMENT
            ? "CONFIRMED"
            : null;

        if (nextStatus && payment.booking.status !== nextStatus) {
          await transitionBookingStatus({
            bookingId: payment.bookingId,
            newStatus: nextStatus,
            actorId: req.user.id,
            remark: paymentType === PAYMENT_TYPES.DOWN_PAYMENT
              ? "Down payment receipt verified by the operator."
              : paymentType === PAYMENT_TYPES.FULL_PAYMENT
                ? "Full payment receipt verified by the operator."
                : "Balance payment receipt verified by the operator.",
            database: tx,
          });
        }

        if (nextStatus === "PAID") {
          await promoteToReadyForPickup({
            bookingId: payment.bookingId,
            actorId: req.user.id,
            database: tx,
          });
        }

        const bookingAfter = await tx.booking.findUnique({
          where: { id: payment.bookingId },
          include: includeBookingRelations(),
        });

        return {
          updatedPayment: confirmedPayment,
          invoice: paidInvoice,
          updatedBooking: bookingAfter,
        };
      },
      // Same limits as the Stripe webhook: over a remote or cold database the
      // 5 s default can roll back a payment the operator has verified.
      { maxWait: 10000, timeout: 20000 }
    );

    // FR-ANL-002: a manually verified payment is a product event too. Raised
    // after commit, so a rolled-back approval records nothing.
    trackPaymentSuccess({ bookingId: payment.bookingId, payment: updatedPayment, previousPayment: payment });

    await createAuditLog({
      req,
      action: "PAYMENT_APPROVED",
      entityType: "Payment",
      entityId: payment.id,
      details: {
        bookingId: payment.bookingId,
        bookingCode: updatedBooking.bookingCode,
        invoiceId: invoice?.id || null,
        invoiceNo: invoice?.invoiceNo || null,
        receiptApproved: Boolean(existingReceipt),
      },
    });

    if (invoice) {
      await createAuditLog({
        req,
        action: "INVOICE_GENERATED",
        entityType: "Invoice",
        entityId: invoice.id,
        details: {
          bookingId: payment.bookingId,
          bookingCode: updatedBooking.bookingCode,
          invoiceNo: invoice.invoiceNo,
        },
      });
    }

    const customerBookingUrl = `${
      process.env.FRONTEND_URL || "http://localhost:5173"
    }/customer/bookings/${updatedBooking.id}`;

    await notifyCustomerByBooking({
      booking: updatedBooking,
      title: "E-receipt issued",
      message: `Your official payment receipt for booking ${
        updatedBooking.bookingCode || updatedBooking.id
      } has been issued.`,
      type: "PAYMENT_RECEIPT_ISSUED",
      emailSubject: `Official Receipt - ${
        updatedBooking.bookingCode || updatedBooking.id
      }`,
      emailHtml: paymentReceiptTemplate({
        booking: updatedBooking,
        payment: updatedPayment,
        customerUrl: customerBookingUrl,
      }),
    });

    const operatorPaymentUrl = operatorBookingUrl(updatedBooking.id);

    await notifyOperatorUsersByBooking({
      booking: updatedBooking,
      title: "Payment confirmed",
      message: `Payment for booking ${
        updatedBooking.bookingCode || updatedBooking.id
      } has been confirmed.`,
      type: "PAYMENT_CONFIRMED",
      emailSubject: `Payment Confirmed - ${
        updatedBooking.bookingCode || updatedBooking.id
      }`,
      emailHtml: merchantPaymentConfirmedTemplate({
        booking: updatedBooking,
        payment: updatedPayment,
        operatorUrl: operatorPaymentUrl,
      }),
    });

    res.json({
      payment: mapPayment(updatedPayment),
      booking: mapBooking(updatedBooking),
      invoice: mapInvoice(invoice),
    });
  } catch (err) {
    next(err);
  }
}

export async function rejectPayment(req, res, next) {
  try {
    const payment = await prisma.payment.findFirst({
      where: {
        id: parseId(req.params.id, "payment id"),
        booking: {
          is: bookingRelationWhere(req),
        },
      },
      include: {
        booking: {
          include: includeBookingRelations(),
        },
      },
    });

    if (!payment) {
      return res.status(404).json({ message: "Payment not found" });
    }

    // F3 fix: never reject an already-captured payment. Setting a PAID payment
    // (e.g. confirmed via Stripe) to FAILED here would leave money captured
    // while the booking is pushed back to PENDING_PAYMENT with no refund.
    if (!["UNPAID", "PENDING_VERIFICATION", "DOWN_PAYMENT_PENDING_VERIFICATION", "FINAL_PAYMENT_PENDING_VERIFICATION"].includes(payment.status)) {
      return res.status(400).json({
        message: `Cannot reject a payment with status ${payment.status}`,
      });
    }

    const rejectionData = { status: "FAILED" };
    if (payment.downPaymentStatus === "PENDING_VERIFICATION") {
      rejectionData.downPaymentStatus = "FAILED";
    }
    if (payment.finalPaymentStatus === "PENDING_VERIFICATION") {
      rejectionData.finalPaymentStatus = "FAILED";
    }

    const updatedPayment = await prisma.payment.update({
      where: { id: payment.id },
      data: rejectionData,
    });

    const existingReceipt = await prisma.receipt.findUnique({
      where: {
        bookingId: payment.bookingId,
      },
    });

    if (existingReceipt) {
      await prisma.receipt.update({
        where: {
          bookingId: payment.bookingId,
        },
        data: {
          status: "REJECTED",
          remarks:
            req.body?.remarks ||
            existingReceipt.remarks ||
            "Receipt rejected by operator.",
          verifiedAt: new Date(),
        },
      });
    }

    const updatedBooking = await prisma.booking.update({
      where: { id: payment.bookingId },
      data: {
        status: "PENDING_PAYMENT",
      },
      include: includeBookingRelations(),
    });

    await createAuditLog({
      req,
      action: "PAYMENT_REJECTED",
      entityType: "Payment",
      entityId: payment.id,
      details: {
        bookingId: payment.bookingId,
        bookingCode: updatedBooking.bookingCode,
        receiptRejected: Boolean(existingReceipt),
        remarks: req.body?.remarks || null,
      },
    });

    await createCustomerNotification({
      booking: updatedBooking,
      title: "Payment receipt rejected",
      message: `Your payment receipt for booking ${
        updatedBooking.bookingCode || updatedBooking.id
      } was rejected. Please upload a valid receipt again.`,
      type: "PAYMENT_REJECTED",
      emailSubject: `Payment Receipt Rejected - ${
        updatedBooking.bookingCode || updatedBooking.id
      }`,
      emailHtml: bookingStatusTemplate({
        booking: updatedBooking,
        status: "PAYMENT_REJECTED",
        customerUrl: `${
          process.env.FRONTEND_URL || "http://localhost:5173"
        }/customer/upload-receipt/${updatedBooking.id}`,
      }),
    });

    res.json({
      payment: mapPayment(updatedPayment),
      booking: mapBooking(updatedBooking),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Invoices
 */
export async function getOperatorInvoices(req, res, next) {
  try {
    const invoices = await prisma.invoice.findMany({
      where: {
        booking: {
          is: bookingRelationWhere(req),
        },
      },
      include: {
        booking: {
          include: includeBookingRelations(),
        },
      },
      orderBy: { issuedAt: "desc" },
    });

    res.json({
      invoices: invoices.map((invoice) => ({
        ...mapInvoice(invoice),
        booking: mapBooking(invoice.booking),
      })),
    });
  } catch (err) {
    next(err);
  }
}

export async function sendInvoice(req, res, next) {
  try {
    const invoice = await prisma.invoice.findFirst({
      where: {
        id: parseId(req.params.id, "invoice id"),
        booking: {
          is: bookingRelationWhere(req),
        },
      },
      include: {
        booking: {
          include: includeBookingRelations(),
        },
      },
    });

    if (!invoice) {
      return res.status(404).json({ message: "Invoice not found" });
    }

    const updatedInvoice = await prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        status: "SENT",
        sentAt: new Date(),
      },
    });

    await createAuditLog({
      req,
      action: "INVOICE_SENT",
      entityType: "Invoice",
      entityId: invoice.id,
      details: {},
    });

    const customerUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/customer/invoices`;

    await createCustomerNotification({
      booking: invoice.booking,
      title: "Invoice sent",
      message: `Invoice ${invoice.invoiceNo} for booking ${
        invoice.booking.bookingCode || invoice.booking.id
      } has been sent.`,
      type: "INVOICE_SENT",
      emailSubject: `Invoice ${invoice.invoiceNo} - ${
        invoice.booking.bookingCode || invoice.booking.id
      }`,
      emailHtml: invoiceSentTemplate({
        invoice: updatedInvoice,
        booking: invoice.booking,
        customerUrl,
      }),
    });

    res.json({
      invoice: mapInvoice(updatedInvoice),
    });
  } catch (err) {
    next(err);
  }
}

export async function resendInvoiceByPayment(req, res, next) {
  try {
    const payment = await prisma.payment.findFirst({
      where: {
        id: parseId(req.params.id, "payment id"),
        booking: {
          is: bookingRelationWhere(req),
        },
      },
      include: {
        booking: {
          include: includeBookingRelations(),
        },
      },
    });

    if (!payment) {
      return res.status(404).json({ message: "Payment not found" });
    }

    if (payment.status !== "PAID") {
      return res.status(400).json({
        message: "Invoice can only be sent after payment is paid.",
      });
    }

    const invoice = await generateInvoiceForBooking(
      payment.bookingId,
      payment.amount,
      prisma,
      { status: "SENT" }
    );

    const booking = await prisma.booking.findUnique({
      where: {
        id: payment.bookingId,
      },
      include: includeBookingRelations(),
    });

    await createAuditLog({
      req,
      action: "INVOICE_RESENT",
      entityType: "Invoice",
      entityId: invoice.id,
      details: {
        bookingId: booking.id,
        bookingCode: booking.bookingCode,
        invoiceNo: invoice.invoiceNo,
      },
    });

    const customerUrl = `${
      process.env.FRONTEND_URL || "http://localhost:5173"
    }/customer/invoices`;

    await createCustomerNotification({
      booking,
      title: "Invoice sent",
      message: `Invoice ${invoice.invoiceNo} for booking ${
        booking.bookingCode || booking.id
      } has been sent again.`,
      type: "INVOICE_RESENT",
      emailSubject: `Invoice ${invoice.invoiceNo} - ${
        booking.bookingCode || booking.id
      }`,
      emailHtml: invoiceSentTemplate({
        invoice,
        booking,
        customerUrl,
      }),
    });

    res.json({
      message: "Invoice sent successfully",
      invoice: mapInvoice(invoice),
      booking: mapBooking(booking),
    });
  } catch (err) {
    next(err);
  }
}

export async function resendReceiptByPayment(req, res, next) {
  try {
    const payment = await prisma.payment.findFirst({
      where: {
        id: parseId(req.params.id, "payment id"),
        booking: {
          is: bookingRelationWhere(req),
        },
      },
      include: {
        booking: {
          include: includeBookingRelations(),
        },
      },
    });

    if (!payment) {
      return res.status(404).json({ message: "Payment not found" });
    }

    if (payment.status !== "PAID") {
      return res.status(400).json({
        message: "Receipt can only be sent after payment is paid.",
      });
    }

    const booking = payment.booking;

    await createAuditLog({
      req,
      action: "PAYMENT_RECEIPT_RESENT",
      entityType: "Payment",
      entityId: payment.id,
      details: {
        bookingId: booking.id,
        bookingCode: booking.bookingCode,
        method: payment.method,
        amount: toNumber(payment.amount),
      },
    });

    const customerUrl = `${
      process.env.FRONTEND_URL || "http://localhost:5173"
    }/customer/bookings/${booking.id}`;

    await createCustomerNotification({
      booking,
      title: "Payment receipt sent",
      message: `Payment receipt for booking ${
        booking.bookingCode || booking.id
      } has been sent again.`,
      type: "PAYMENT_RECEIPT_RESENT",
      emailSubject: `Payment Receipt - ${booking.bookingCode || booking.id}`,
      emailHtml: paymentReceiptTemplate({
        booking,
        payment,
        customerUrl,
      }),
    });

    res.json({
      message: "Receipt sent successfully",
      payment: mapPayment(payment),
      booking: mapBooking(booking),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Notifications
 */
export async function getOperatorNotifications(req, res, next) {
  try {
    const notifications = await prisma.notification.findMany({
      where: {
        userId: req.user.id,
      },
      orderBy: { createdAt: "desc" },
    });

    res.json({
      notifications,
    });
  } catch (err) {
    next(err);
  }
}

export async function markNotificationRead(req, res, next) {
  try {
    await prisma.notification.updateMany({
      where: {
        id: parseId(req.params.id, "notification id"),
        userId: req.user.id,
      },
      data: {
        isRead: true,
      },
    });

    res.json({
      message: "Notification marked as read",
    });
  } catch (err) {
    next(err);
  }
}

export async function markAllNotificationsRead(req, res, next) {
  try {
    await prisma.notification.updateMany({
      where: {
        userId: req.user.id,
      },
      data: {
        isRead: true,
      },
    });

    res.json({
      message: "All notifications marked as read",
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Reports
 */
export async function getOperatorReports(req, res, next) {
  try {
    const operatorId =
      req.user.role === "MASTER_SELLER" ? null : req.user.operatorId;

    const [bookings, forecast] = await Promise.all([
      prisma.booking.findMany({
        where: bookingWhere(req),
        include: { payment: true },
        orderBy: { createdAt: "asc" },
      }),
      generateForecast(operatorId).catch(() => ({
        historical: [],
        forecast: [],
        summary: null,
      })),
    ]);

    const paidBookings = bookings.filter(
      (booking) => booking.payment?.status === "PAID" || booking.status === "PAID"
    );

    const cancelledBookings = bookings.filter(
      (booking) => booking.status === "CANCELLED" || booking.status === "REJECTED"
    );

    const totalRevenue = paidBookings.reduce(
      (sum, booking) => sum + toNumber(booking.totalAmount),
      0
    );

    const paymentMethods = paidBookings.reduce((acc, booking) => {
      const method = booking.payment?.method || "Unknown";
      acc[method] = (acc[method] || 0) + toNumber(booking.totalAmount);
      return acc;
    }, {});

    // Add this inside getOperatorReports, RIGHT AFTER the paymentMethods calculation
    // Wrap in try-catch so it doesn't break the whole endpoint if something goes wrong

let topBookedServices = [];
try {
  const serviceBookings = bookings.reduce((acc, booking) => {
    const serviceName = booking.serviceName || "Unknown Service";
    
    if (!acc[serviceName]) {
      let category = 'Service';
      const name = serviceName.toLowerCase();
      
      if (name.includes('gocar') || name.includes('vios') || name.includes('perdana') || 
          name.includes('honda') || name.includes('toyota') || name.includes('mitsubishi') ||
          name.includes('car') || name.includes('vehicle')) {
        category = 'Vehicle';
      } else if (name.includes('suite') || name.includes('room') || name.includes('deluxe') || 
                 name.includes('premium') || name.includes('hotel')) {
        category = 'Room';
      } else if (name.includes('transfer') || name.includes('airport')) {
        category = 'Transport';
      } else if (name.includes('package')) {
        category = 'Package';
      }
      
      acc[serviceName] = {
        name: serviceName,
        bookingCount: 0,
        revenue: 0,
        category: category
      };
    }
    
    acc[serviceName].bookingCount += 1;
    
    if (booking.payment?.status === "PAID" || booking.status === "PAID") {
      acc[serviceName].revenue += toNumber(booking.totalAmount);
    }
    
    return acc;
  }, {});

  topBookedServices = Object.values(serviceBookings)
    .sort((a, b) => b.bookingCount - a.bookingCount)
    .slice(0, 8)
    .map((service, index) => ({
      id: index + 1,
      ...service
    }));
} catch (err) {
  console.error("Error calculating topBookedServices:", err);
  topBookedServices = []; // Fallback to empty array
}

    res.json({
      summary: {
        totalRevenue,
        totalBookings: bookings.length,
        paidBookings: paidBookings.length,
        topBookedServices: topBookedServices,
        pendingPayments: bookings.filter(
          (booking) =>
            booking.payment?.status === "UNPAID" ||
            booking.payment?.status === "PENDING_VERIFICATION"
        ).length,
        cancellationRate: bookings.length
          ? Math.round((cancelledBookings.length / bookings.length) * 100)
          : 0,
        paymentCompletionRate: bookings.length
          ? Math.round((paidBookings.length / bookings.length) * 100)
          : 0,
      },
      revenueTrend: forecast.historical,
      paymentMethodBreakdown: Object.entries(paymentMethods).map(([method, amount]) => ({
        method,
        amount,
      })),
      demandForecast: forecast.forecast,
      forecastSummary: forecast.summary,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Analytics & Demand Forecast
 */
export async function getOperatorAnalytics(req, res, next) {
  try {
    let operatorId;
    if (req.user.role === "MASTER_SELLER") {
      const qId = req.query.operatorId;
      operatorId = qId ? Number(qId) : null;
    } else {
      operatorId = req.user.operatorId;
    }

    const year = req.query.year ? Number(req.query.year) : null;
    const month = req.query.month ? Number(req.query.month) : null;

    const analytics = await generateAnalytics(
      operatorId,
      year && month ? { year, month } : {}
    );

    res.json(analytics);
  } catch (err) {
    next(err);
  }
}

/**
 * Operator settings
 */
export async function deleteOperator(req, res, next) {
  try {
    const id = parseId(req.params.id, "operator id");

    const operator = await prisma.operator.findUnique({
      where: { id },
      include: {
        users: {
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
          },
        },
        bookings: {
          select: {
            id: true,
            bookingCode: true,
            status: true,
          },
        },
        configs: true,
      },
    });

    if (!operator) {
      return res.status(404).json({
        message: "Operator not found",
      });
    }

    if (operator.bookings.length > 0) {
      return res.status(409).json({
        message:
          "This operator already has bookings and cannot be hard deleted. Suspend the operator instead to preserve booking, payment, invoice, and audit history.",
        bookingCount: operator.bookings.length,
        bookings: operator.bookings.slice(0, 10),
      });
    }

    const userIds = operator.users.map((user) => user.id);

    await prisma.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          userId: req.user?.id || null,
          action: "OPERATOR_DELETED",
          entityType: "Operator",
          entityId: String(operator.id),
          details: {
            operatorCode: operator.operatorCode,
            companyName: operator.companyName,
            email: operator.email,
            deletedUsers: operator.users.map((user) => ({
              id: user.id,
              email: user.email,
              role: user.role,
            })),
            reason:
              "Admin deleted operator because it was created for the wrong company.",
          },
        },
      });

      if (userIds.length > 0) {
        const customerBookingUsers = await tx.booking.findMany({
          where: {
            customerId: {
              in: userIds,
            },
          },
          select: {
            customerId: true,
          },
          distinct: ["customerId"],
        });

        const protectedUserIds = customerBookingUsers.map((booking) => booking.customerId);

        const deletableUserIds = userIds.filter(
          (userId) => !protectedUserIds.includes(userId)
        );

        await tx.refreshToken.deleteMany({
          where: {
            userId: {
              in: userIds,
            },
          },
        });

        await tx.notification.deleteMany({
          where: {
            userId: {
              in: userIds,
            },
          },
        });

        if (protectedUserIds.length > 0) {
          await tx.user.updateMany({
            where: {
              id: {
                in: protectedUserIds,
              },
            },
            data: {
              operatorId: null,
              operatorAccessLevel: null,
              operatorUserStatus: "SUSPENDED",
            },
          });
        }

        if (deletableUserIds.length > 0) {
          await tx.user.deleteMany({
            where: {
              id: {
                in: deletableUserIds,
              },
            },
          });
        }
      }

      await tx.bNPLConfig.deleteMany({
        where: {
          operatorId: operator.id,
        },
      });

      await tx.hostBookingIntent.deleteMany({
        where: {
          operatorId: operator.id,
        },
      });

      await tx.listing.deleteMany({
        where: { operatorId: operator.id },
      });

      await tx.branch.deleteMany({
        where: { operatorId: operator.id },
      });

      await tx.operator.delete({
        where: {
          id: operator.id,
        },
      });
    });

    res.json({
      message: "Operator deleted successfully",
      operatorId: id,
      operatorCode: operator.operatorCode,
      companyName: operator.companyName,
    });
  } catch (err) {
    next(err);
  }
}

function getOperatorIdFromRequest(req) {
  if (req.user.role === "MASTER_SELLER") {
    return req.user.operatorId || null;
  }

  return req.user.operatorId;
}

function getDefaultAcceptedPaymentMethods() {
  return {
    stripe: true,
    duitnow: true,
    spay: false,
    bankTransfer: true,
    cash: false,
  };
}

async function getOrCreateOperatorConfig(operatorId) {
  let config = await prisma.bNPLConfig.findFirst({
    where: { operatorId },
    orderBy: { createdAt: "desc" },
  });

  if (!config) {
    const platformSettings = await getPlatformSettings();
    config = await prisma.bNPLConfig.create({
      data: {
        operatorId,
        paymentDeadlineDays: platformSettings.defaultPaymentDeadlineDays,
        allowReceiptUpload: true,
        autoCancelOverdue: true,
        bookingResponseDeadlineMinutes: 120,
        autoRejectInactiveBooking: true,
        acceptedPaymentMethods: getDefaultAcceptedPaymentMethods(),
        manualPaymentNote:
          "Please upload your DuitNow/SPay receipt after payment.",
        operatorReminderBeforeAutoRejectMinutes: 30,
        enableOperatorReminderAlerts: true,
      },
    });
  }

  return config;
}

export async function createOperatorUser(req, res, next) {
  try {
    const operatorId = parseId(req.params.id, "operator id");

    const {
      name,
      email,
      password,
      accessLevel = "STAFF",
      sendWelcomeEmail = true,
    } = req.body;

    if (!name || !email) {
      return res.status(400).json({
        message: "Name and email are required",
      });
    }

    if (!["OWNER", "STAFF"].includes(accessLevel)) {
      return res.status(400).json({
        message: "Invalid operator access level",
      });
    }

    const operator = await prisma.operator.findUnique({
      where: { id: operatorId },
    });

    if (!operator) {
      return res.status(404).json({
        message: "Operator/company not found",
      });
    }

    const existingUser = await prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      return res.status(409).json({
        message: "A user account with this email already exists",
      });
    }

    const loginPassword = password || "Password123!";
    const hashedPassword = await bcrypt.hash(loginPassword, 10);
    const userCode = await generateUserCode("NORMAL_SELLER");

    const user = await prisma.user.create({
      data: {
        userCode,
        name,
        email,
        password: hashedPassword,
        role: "NORMAL_SELLER",
        emailVerifiedAt: null,
        operatorAccessLevel: accessLevel,
        operatorUserStatus: "ACTIVE",
        operatorId: operator.id,
      },
      select: {
        id: true,
        userCode: true,
        name: true,
        email: true,
        role: true,
        operatorAccessLevel: true,
        operatorUserStatus: true,
        operatorId: true,
        createdAt: true,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user?.id || null,
        action: "OPERATOR_USER_CREATED",
        entityType: "User",
        entityId: String(user.id),
        details: {
          operatorId: operator.id,
          companyName: operator.companyName,
          accessLevel,
        },
      },
    });

    if (sendWelcomeEmail) {
      await sendEmail({
        to: user.email,
        subject: "Your DriveNowMY staff account has been created",
        type: "OPERATOR_STAFF_ACCOUNT_CREATED",
        relatedEntityType: "User",
        relatedEntityId: user.id,
        userId: user.id,
        html: `
          <div style="font-family:Arial,sans-serif;line-height:1.6;">
            <h2>Operator account created</h2>
            <p>Hello ${user.name},</p>
            <p>Your account for <strong>${operator.companyName}</strong> has been created.</p>

            <table style="border-collapse:collapse;width:100%;max-width:520px;">
              <tr>
                <td style="padding:8px;border:1px solid #ddd;"><strong>Email</strong></td>
                <td style="padding:8px;border:1px solid #ddd;">${user.email}</td>
              </tr>
              <tr>
                <td style="padding:8px;border:1px solid #ddd;"><strong>Temporary Password</strong></td>
                <td style="padding:8px;border:1px solid #ddd;">${loginPassword}</td>
              </tr>
              <tr>
                <td style="padding:8px;border:1px solid #ddd;"><strong>Access Level</strong></td>
                <td style="padding:8px;border:1px solid #ddd;">${accessLevel}</td>
              </tr>
            </table>

            <p>Please login using the temporary password above.</p>
          </div>
        `,
      });
    }

    res.status(201).json({
      message: "Operator user created successfully",
      user,
    });
  } catch (err) {
    if (err.code === "P2002") {
      return res.status(409).json({
        message: "Duplicate user value detected. Please use another email.",
        target: err.meta?.target,
      });
    }

    next(err);
  }
}

export async function getOperatorSettings(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const operatorId = getOperatorIdFromRequest(req);

    if (!operatorId) {
      return res.status(400).json({
        message: "No operator profile is linked to this account.",
      });
    }

    const operator = await prisma.operator.findUnique({
      where: { id: operatorId },
      include: {
        configs: {
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });

    if (!operator) {
      return res.status(404).json({ message: "Operator not found" });
    }

    const config = operator.configs[0] || (await getOrCreateOperatorConfig(operatorId));
    const deadlineTier = await getOperatorDeadlineTierStatus(operatorId);

    res.json({
      deadlineTier,
      user: {
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        role: req.user.role,
        operatorId: req.user.operatorId,
      },
      operator: {
        id: operator.id,
        operatorCode: operator.operatorCode,
        companyName: operator.companyName,
        email: operator.email,
        phone: operator.phone,
        logoUrl: operator.logoUrl,
        status: operator.status,
        mfaEnabled: operator.mfaEnabled,
      },
      config: {
        ...config,
        acceptedPaymentMethods:
          config.acceptedPaymentMethods || getDefaultAcceptedPaymentMethods(),
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function updateOperatorSettings(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const operatorId = getOperatorIdFromRequest(req);

    if (!operatorId) {
      return res.status(400).json({
        message: "No operator profile is linked to this account.",
      });
    }

    const {
      bookingResponseDeadlineMinutes,
      autoRejectInactiveBooking,
      acceptedPaymentMethods,
      manualPaymentNote,
      operatorReminderBeforeAutoRejectMinutes,
      enableOperatorReminderAlerts,
      companyLogo,
      invoiceFooterText,
      bookingRejectedEmailText,
      autoRejectedEmailText,
      bookingCancelledEmailText,
      bookingCompletedEmailText,
      paymentRequestEmailText,
      alternativeSuggestedEmailText,
      emailFooterText,
      paymentDeadlineDays,

      overtimeFee,
      blockNightHandover,

      // BNPLB-85 - Driver rules
      driverAgeRulesEnabled,
      minDriverAge,
      youngDriverSurchargeEnabled,
      youngDriverMaxAge,
      youngDriverSurcharge,

      downPaymentPercent,
      allowReceiptUpload,
      partialRefundElected,
      partialRefundPercent,
      mfaEnabled,
      } = req.body || {};

    const parsedBookingDeadline = Number(bookingResponseDeadlineMinutes);
    const parsedOperatorReminder = Number(operatorReminderBeforeAutoRejectMinutes);
    const configForValidation = await getOrCreateOperatorConfig(operatorId);
    const deadlinePolicy = await getPlatformDeadlinePolicy();
    const parsedPaymentDeadlineDays = paymentDeadlineDays === undefined
      ? configForValidation.paymentDeadlineDays
      : Number(paymentDeadlineDays);
    // Only a tier the operator is choosing now has to be published. Checking the
    // stored tier on every save would lock an operator out of all other settings
    // once the platform withdraws their tier.
    if (paymentDeadlineDays !== undefined && !validatePublishedDeadline(deadlinePolicy, parsedPaymentDeadlineDays)) {
      return res.status(400).json({ message: `Payment deadline must be one of the published tiers: ${deadlinePolicy.publishedTiers.join(", ")} days.` });
    }

    if (
      !Number.isInteger(parsedBookingDeadline) ||
      parsedBookingDeadline < 10 ||
      parsedBookingDeadline > 1440
    ) {
      return res.status(400).json({
        message: "Booking response deadline must be between 10 and 1440 minutes.",
      });
    }

    if (
      !Number.isInteger(parsedOperatorReminder) ||
      parsedOperatorReminder < 5 ||
      parsedOperatorReminder > parsedBookingDeadline
    ) {
      return res.status(400).json({
        message:
          "Operator reminder must be at least 5 minutes and cannot exceed the booking response deadline.",
      });
    }

    if (mfaEnabled !== undefined && typeof mfaEnabled !== "boolean") {
      return res.status(400).json({ message: "MFA setting must be true or false." });
    }

    const config = configForValidation;
    const operatorBefore = companyLogo === undefined && mfaEnabled === undefined
      ? null
      : await prisma.operator.findUnique({
          where: { id: operatorId },
          select: { logoUrl: true, mfaEnabled: true },
        });

    // #12 fix: PATCH semantics — only overwrite a field when the request actually
    // sent it. Previously any omitted field was forced to null (e.g. saving the
    // reminder settings silently wiped invoiceFooterText and the operator logo).
    const configData = {
      bookingResponseDeadlineMinutes: parsedBookingDeadline,
      autoRejectInactiveBooking: Boolean(autoRejectInactiveBooking),
      acceptedPaymentMethods:
        acceptedPaymentMethods || getDefaultAcceptedPaymentMethods(),
      operatorReminderBeforeAutoRejectMinutes: parsedOperatorReminder,
      enableOperatorReminderAlerts: Boolean(enableOperatorReminderAlerts),
      paymentDeadlineDays: parsedPaymentDeadlineDays,
    };

    // =========================================================
    // BNPLB-85 - Down payment
    // =========================================================
    if (downPaymentPercent !== undefined) {
      const value = Number(
        downPaymentPercent
      );

      if (
        !Number.isInteger(value) ||
        value < 0 ||
        value > 100
      ) {
        return res.status(400).json({
          message:
            "Down payment percentage must be between 0 and 100.",
        });
      }

      configData.downPaymentPercent =
        value;
    }


    // =========================================================
    // BNPLB-85 - Receipt upload
    // =========================================================
    if (allowReceiptUpload !== undefined) {
      configData.allowReceiptUpload =
        allowReceiptUpload === true ||
        allowReceiptUpload === "true";
    }


    // =========================================================
    // BNPLB-85 - Partial refund
    // =========================================================
    if (partialRefundElected !== undefined) {
      configData.partialRefundElected =
        partialRefundElected === true ||
        partialRefundElected === "true";
    }

    if (
      partialRefundPercent !== undefined &&
      partialRefundPercent !== null &&
      partialRefundPercent !== ""
    ) {
      const value = Number(
        partialRefundPercent
      );

      if (
        !Number.isInteger(value) ||
        value < 1 ||
        value > 99
      ) {
        return res.status(400).json({
          message:
            "Partial refund percentage must be between 1 and 99.",
        });
      }

      configData.partialRefundPercent =
        value;
    }

    if (
      configData.partialRefundElected ===
      false
    ) {
      configData.partialRefundPercent =
        null;
    }

    if (manualPaymentNote !== undefined) {
      configData.manualPaymentNote = manualPaymentNote || null;
    }
    if (companyLogo !== undefined) {
      configData.invoiceLogoUrl = companyLogo || null;
    }
    if (invoiceFooterText !== undefined) {
      configData.invoiceFooterText = invoiceFooterText || null;
    }
    if (bookingRejectedEmailText !== undefined) {
      configData.bookingRejectedEmailText = bookingRejectedEmailText || null;
    }
    if (autoRejectedEmailText !== undefined) {
      configData.autoRejectedEmailText = autoRejectedEmailText || null;
    }
    if (bookingCancelledEmailText !== undefined) {
      configData.bookingCancelledEmailText = bookingCancelledEmailText || null;
    }
    if (bookingCompletedEmailText !== undefined) {
      configData.bookingCompletedEmailText = bookingCompletedEmailText || null;
    }
    if (paymentRequestEmailText !== undefined) {
      configData.paymentRequestEmailText = paymentRequestEmailText || null;
    }
    if (alternativeSuggestedEmailText !== undefined) {
      configData.alternativeSuggestedEmailText = alternativeSuggestedEmailText || null;
    }
    if (emailFooterText !== undefined) {
      configData.emailFooterText = emailFooterText || null;
    }

    // Overtime (SRS 4.3.5). Empty means no overtime charge.
    if (overtimeFee !== undefined) {
      const text = overtimeFee === null ? "" : String(overtimeFee).trim();
      if (text === "") {
        configData.overtimeFee = null;
      } else if (!/^\d+(\.\d{1,2})?$/.test(text) || Number(text) > 99999999.99) {
        return res.status(400).json({
          message: "Overtime charge must be an amount in RM with up to 2 decimal places.",
        });
      } else {
        configData.overtimeFee = Number(text) > 0 ? text : null;
      }
    }
    if (blockNightHandover !== undefined) {
      configData.blockNightHandover = blockNightHandover === true || blockNightHandover === "true";
    }

    // =========================================================
    // BNPLB-85 - Driver rules
    // =========================================================

    // Master switch, off by default. While off, no date of birth is asked
    // and the age fields below are kept but not applied.
    if (driverAgeRulesEnabled !== undefined) {
      configData.driverAgeRulesEnabled =
        driverAgeRulesEnabled === true ||
        driverAgeRulesEnabled === "true";
    }

    if (minDriverAge !== undefined) {
      const value = Number(minDriverAge);

      if (
        !Number.isInteger(value) ||
        value < 17 ||
        value > 99
      ) {
        return res.status(400).json({
          message:
            "Minimum driver age must be a whole number between 17 and 99.",
        });
      }

      configData.minDriverAge = value;
    }


    if (youngDriverSurchargeEnabled !== undefined) {
      configData.youngDriverSurchargeEnabled =
        youngDriverSurchargeEnabled === true ||
        youngDriverSurchargeEnabled === "true";
    }


    if (youngDriverMaxAge !== undefined) {
      const value = Number(
        youngDriverMaxAge
      );

      if (
        !Number.isInteger(value) ||
        value < 17 ||
        value > 99
      ) {
        return res.status(400).json({
          message:
            "Young driver maximum age must be a whole number between 17 and 99.",
        });
      }

      configData.youngDriverMaxAge =
        value;
    }


    if (youngDriverSurcharge !== undefined) {
      const text =
        String(
          youngDriverSurcharge ?? ""
        ).trim();

      if (text === "") {
        configData.youngDriverSurcharge =
          null;
      } else {
        const value = Number(text);

        if (
          !Number.isFinite(value) ||
          value < 0
        ) {
          return res.status(400).json({
            message:
              "Young driver surcharge must be RM0 or more.",
          });
        }

        configData.youngDriverSurcharge =
          value.toFixed(2);
      }
    }


    // Validate the final combination using either
    // the new request values or the existing config.
    const effectiveMinDriverAge =
      configData.minDriverAge ??
      configForValidation.minDriverAge ??
      21;

    const effectiveYoungDriverMaxAge =
      configData.youngDriverMaxAge ??
      configForValidation.youngDriverMaxAge ??
      24;

    const effectiveYoungDriverEnabled =
      configData.youngDriverSurchargeEnabled ??
      configForValidation.youngDriverSurchargeEnabled ??
      false;

    const effectiveYoungDriverSurcharge =
      configData.youngDriverSurcharge ??
      configForValidation.youngDriverSurcharge;

    // The surcharge fields are hidden while driver age rules are off, so
    // they are only checked when the rules are on.
    const effectiveDriverAgeRulesEnabled =
      configData.driverAgeRulesEnabled ??
      configForValidation.driverAgeRulesEnabled ??
      false;


    if (
      effectiveDriverAgeRulesEnabled &&
      effectiveYoungDriverEnabled &&
      effectiveYoungDriverMaxAge <
        effectiveMinDriverAge
    ) {
      return res.status(400).json({
        message:
          "Young driver maximum age cannot be lower than the minimum driver age.",
      });
    }


    if (
      effectiveDriverAgeRulesEnabled &&
      effectiveYoungDriverEnabled &&
      (
        effectiveYoungDriverSurcharge ===
          null ||
        effectiveYoungDriverSurcharge ===
          undefined ||
        Number(
          effectiveYoungDriverSurcharge
        ) <= 0
      )
    ) {
      return res.status(400).json({
        message:
          "Enter a young driver surcharge greater than RM0 when the surcharge is enabled.",
      });
    }

    const updatedConfig = await prisma.bNPLConfig.update({
      where: { id: config.id },
      data: configData,
    });

    const operatorUpdates = {};
    if (companyLogo !== undefined) {
      operatorUpdates.logoUrl = companyLogo || null;
    }
    if (mfaEnabled !== undefined) {
      operatorUpdates.mfaEnabled = mfaEnabled;
    }
    const updatedOperator = Object.keys(operatorUpdates).length
      ? await prisma.operator.update({
          where: { id: operatorId },
          data: operatorUpdates,
        })
      : await prisma.operator.findUnique({ where: { id: operatorId } });

    await createAuditLog({
      req,
      action: "OPERATOR_SETTINGS_UPDATED",
      entityType: "BNPLConfig",
      entityId: updatedConfig.id,
      before: {
        ...Object.fromEntries(Object.keys(configData).map((key) => [key, config[key]])),
        ...(operatorBefore ? {
          operatorLogoUrl: operatorBefore.logoUrl,
          operatorMfaEnabled: operatorBefore.mfaEnabled,
        } : {}),
      },
      after: {
        ...Object.fromEntries(Object.keys(configData).map((key) => [key, updatedConfig[key]])),
        ...(operatorBefore ? {
          operatorLogoUrl: updatedOperator.logoUrl,
          operatorMfaEnabled: updatedOperator.mfaEnabled,
        } : {}),
      },
      details: {
        operatorId,
      },
    });

    res.json({
      message: "Operator settings updated successfully",
      operator: updatedOperator,
      config: {
        ...updatedConfig,
        acceptedPaymentMethods:
          updatedConfig.acceptedPaymentMethods || getDefaultAcceptedPaymentMethods(),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ── Integration / API keys (owner self-serve) ───────────────────────────────

function normalizeOrigin(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // An origin has no path/query/hash.
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) return null;

  return url.origin;
}

function buildEmbedSnippet(operator) {
  const frontendBase = process.env.FRONTEND_URL || "https://YOUR-BNPL-FRONTEND";
  return [
    `<!-- 1) Server-side: POST to /api/host/bookings with your x-bnpl-api-key -->`,
    `<!--    to obtain a single-use handoffToken (operatorCode: ${operator.operatorCode}). -->`,
    `<script src="${frontendBase}/embed/v1/bnpl-embed.js"></script>`,
    `<script>`,
    `  BNPL.open({`,
    `    handoffToken: HANDOFF_TOKEN_FROM_YOUR_SERVER,`,
    `    onSuccess: function (b) { /* booking submitted: b.bookingCode */ },`,
    `    onClose:   function () { /* customer closed the modal */ }`,
    `  });`,
    `</script>`,
  ].join("\n");
}

export async function getOperatorIntegration(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const operatorId = getOperatorIdFromRequest(req);
    if (!operatorId) {
      return res.status(400).json({ message: "No operator profile is linked to this account." });
    }

    const operator = await prisma.operator.findUnique({ where: { id: operatorId } });
    if (!operator) {
      return res.status(404).json({ message: "Operator not found" });
    }

    res.json({
      operatorCode: operator.operatorCode,
      hasApiKey: Boolean(operator.apiKeyHash),
      apiKeyPrefix: operator.apiKeyPrefix || null,
      apiKeyRotatedAt: operator.apiKeyRotatedAt || null,
      allowedOrigins: operator.allowedOrigins || [],
      embedSnippet: buildEmbedSnippet(operator),
    });
  } catch (err) {
    next(err);
  }
}

export async function rotateOperatorApiKey(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const operatorId = getOperatorIdFromRequest(req);
    if (!operatorId) {
      return res.status(400).json({ message: "No operator profile is linked to this account." });
    }

    const apiKey = generateApiKey();

    await prisma.operator.update({
      where: { id: operatorId },
      data: {
        apiKeyHash: apiKey.hash,
        apiKeyPrefix: apiKey.prefix,
        apiKeyRotatedAt: new Date(),
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: "OPERATOR_API_KEY_ROTATED",
        entityType: "Operator",
        entityId: String(operatorId),
      },
    });

    res.json({
      message: "API key rotated. Store it now — it will not be shown again.",
      apiKey: apiKey.key, // shown once
      apiKeyPrefix: apiKey.prefix,
      apiKeyRotatedAt: new Date(),
    });
  } catch (err) {
    next(err);
  }
}

export async function revokeOperatorApiKey(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const operatorId = getOperatorIdFromRequest(req);
    if (!operatorId) {
      return res.status(400).json({ message: "No operator profile is linked to this account." });
    }

    await prisma.operator.update({
      where: { id: operatorId },
      data: { apiKeyHash: null, apiKeyPrefix: null, apiKeyRotatedAt: null },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: "OPERATOR_API_KEY_REVOKED",
        entityType: "Operator",
        entityId: String(operatorId),
      },
    });

    res.json({ message: "API key revoked. Host calls using it will now be rejected." });
  } catch (err) {
    next(err);
  }
}

export async function updateOperatorAllowedOrigins(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const operatorId = getOperatorIdFromRequest(req);
    if (!operatorId) {
      return res.status(400).json({ message: "No operator profile is linked to this account." });
    }

    const input = Array.isArray(req.body?.allowedOrigins) ? req.body.allowedOrigins : null;
    if (!input) {
      return res.status(400).json({ message: "allowedOrigins must be an array" });
    }
    if (input.length > 20) {
      return res.status(400).json({ message: "Too many origins (max 20)" });
    }

    const normalized = [];
    for (const raw of input) {
      const origin = normalizeOrigin(raw);
      if (!origin) {
        return res.status(400).json({
          message: `Invalid origin: "${raw}". Use scheme + host only, e.g. https://example.com`,
        });
      }
      if (!normalized.includes(origin)) normalized.push(origin);
    }

    const operator = await prisma.operator.update({
      where: { id: operatorId },
      data: { allowedOrigins: normalized },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: "OPERATOR_ORIGINS_UPDATED",
        entityType: "Operator",
        entityId: String(operatorId),
        details: { allowedOrigins: normalized },
      },
    });

    res.json({ message: "Allowed origins updated", allowedOrigins: operator.allowedOrigins });
  } catch (err) {
    next(err);
  }
}

// Preview overrides let the settings page show unsaved edits without saving first.
// Only known email-customization keys are accepted; everything else is ignored.
function pickEmailPreviewOverrides(source = {}) {
  const keys = [
    "paymentRequestEmailText",
    "bookingRejectedEmailText",
    "bookingCancelledEmailText",
    "bookingCompletedEmailText",
    "alternativeSuggestedEmailText",
    "autoRejectedEmailText",
    "emailFooterText",
    "manualPaymentNote",
  ];
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function buildSampleBooking({ operator, config }) {
  const now = new Date();
  const pickupDate = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
  const returnDate = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);
  const deadline = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  return {
    id: 1,
    bookingCode: "BNPL-DEMO-0001",
    serviceName: "GoCar Compact Car Rental",
    serviceType: "Car Rental",
    bookingDate: now,
    pickupDate,
    returnDate,
    location: "Kuching, Sarawak",
    totalAmount: 350,
    paymentDeadline: deadline,
    status: "PENDING_PAYMENT",
    customer: {
      name: "Demo Customer",
      email: "customer@example.com",
    },
    operator: {
      id: operator.id,
      companyName: operator.companyName,
      email: operator.email,
      phone: operator.phone,
      logoUrl: operator.logoUrl || config.invoiceLogoUrl,
    },
    payment: {
      id: 1,
      amount: 350,
      method: "STRIPE",
      status: "UNPAID",
      createdAt: now,
      updatedAt: now,
    },
    alternativeServiceName: "GoCar Sedan Alternative",
    alternativePrice: 420,
    alternativePickupDate: pickupDate,
    alternativeReturnDate: returnDate,
    alternativeReason: "The original selected car is unavailable.",
  };
}

export async function previewOperatorEmailTemplate(req, res, next) {
  try {
    if (!canAccessOperator(req)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const operatorId = getOperatorIdFromRequest(req);

    if (!operatorId) {
      return res.status(400).json({
        message: "No operator profile is linked to this account.",
      });
    }

    const template = req.query.template || "invoice_sent";

    const operator = await prisma.operator.findUnique({
      where: { id: operatorId },
    });

    if (!operator) {
      return res.status(404).json({ message: "Operator not found" });
    }

    const storedConfig = await getOrCreateOperatorConfig(operatorId);
    const config = { ...storedConfig, ...pickEmailPreviewOverrides(req.query) };

    // Allow previewing an unsaved logo too.
    const previewOperator = req.query.companyLogo
      ? { ...operator, logoUrl: req.query.companyLogo }
      : operator;

    const booking = buildSampleBooking({ operator: previewOperator, config });

    const customerUrl = `${
      process.env.FRONTEND_URL || "http://localhost:5173"
    }/customer/bookings/${booking.id}`;

    const invoice = {
      id: 1,
      invoiceNo: "INV-DEMO-0001",
      amount: booking.totalAmount,
      status: "SENT",
      issuedAt: new Date(),
      createdAt: new Date(),
    };

    const payment = {
      id: 1,
      amount: booking.totalAmount,
      method: "STRIPE",
      status: "PAID",
      paidAt: new Date(),
      transactionId: "txn_demo_123456",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    let html;
    let subject;

    switch (template) {
      case "booking_accepted":
      case "payment_request":
        subject = `Booking Accepted - ${booking.bookingCode}`;
        html = paymentRequestTemplate({
          booking,
          customerUrl,
          paymentRequestEmailText: config?.paymentRequestEmailText,
          paymentInstructions: config?.manualPaymentNote,
          emailFooterText: config?.emailFooterText,
        });
        break;

      case "booking_rejected":
        subject = `Booking Rejected - ${booking.bookingCode}`;
        html = bookingStatusTemplate({
          booking: { ...booking, status: "REJECTED" },
          status: "REJECTED",
          customerUrl,
          bookingRejectedEmailText: config?.bookingRejectedEmailText,
          emailFooterText: config?.emailFooterText,
        });
        break;

      case "booking_cancelled":
        subject = `Booking Cancelled - ${booking.bookingCode}`;
        html = bookingStatusTemplate({
          booking: { ...booking, status: "CANCELLED" },
          status: "CANCELLED",
          customerUrl,
          bookingCancelledEmailText: config?.bookingCancelledEmailText,
          emailFooterText: config?.emailFooterText,
        });
        break;

      case "booking_completed":
        subject = `Booking Completed - ${booking.bookingCode}`;
        html = bookingStatusTemplate({
          booking: { ...booking, status: "COMPLETED" },
          status: "COMPLETED",
          customerUrl,
          bookingCompletedEmailText: config?.bookingCompletedEmailText,
          emailFooterText: config?.emailFooterText,
        });
        break;

      case "auto_rejected":
        subject = `Booking Auto-Rejected - ${booking.bookingCode}`;
        html = autoRejectedBookingTemplate({
          booking: { ...booking, status: "REJECTED" },
          customerUrl,
          autoRejectedEmailText: config?.autoRejectedEmailText,
        });
        break;

      case "alternative_suggested":
        subject = `Alternative Booking Suggested - ${booking.bookingCode}`;
        html = alternativeSuggestionTemplate({
          booking,
          customerUrl,
          introText: config?.alternativeSuggestedEmailText,
          emailFooterText: config?.emailFooterText,
        });
        break;

      case "payment_receipt":
        subject = `Booking Confirmed & Official Receipt - ${booking.bookingCode}`;
        html = paymentReceiptTemplate({
          booking: { ...booking, payment, status: "PAID" },
          payment,
          customerUrl,
        });
        break;

      case "invoice_sent":
      default:
        subject = `Invoice Issued - ${booking.bookingCode}`;
        html = invoiceSentTemplate({
          invoice,
          booking,
          customerUrl,
        });
        break;
    }

    res.json({
      template,
      subject,
      html,
    });
  } catch (err) {
    next(err);
  }
}

export async function resetOperatorUser(req, res, next) {
  try {
    const operatorId = parseId(req.params.operatorId, "operator id");
    const userId = parseId(req.params.userId, "user id");
    const reason = String(req.body.reason || "").trim();
    if (reason.length < 5) return res.status(400).json({ message: "A reset reason of at least 5 characters is required." });

    const user = await prisma.user.findFirst({
      where: { id: userId, operatorId, role: "NORMAL_SELLER", operatorAccessLevel: { in: ["OWNER", "STAFF"] } },
      include: { operator: { select: { companyName: true } } },
    });
    if (!user) return res.status(404).json({ message: "Operator account not found." });

    const rawToken = crypto.randomBytes(32).toString("hex");
    await prisma.passwordSetupToken.deleteMany({ where: { userId } });
    await prisma.passwordSetupToken.create({
      data: { tokenHash: hashSetupToken(rawToken), userId, expiresAt: new Date(Date.now() + SETUP_TOKEN_EXPIRY_MS) },
    });
    await prisma.refreshToken.deleteMany({ where: { userId } });

    const setupUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/setup-password?token=${rawToken}`;
    const emailResult = await sendEmail({
      to: user.email,
      subject: "Set up your operator password",
      type: "OPERATOR_PASSWORD_RESET",
      relatedEntityType: "User",
      relatedEntityId: userId,
      userId,
      text: `An administrator reset your password for ${user.operator.companyName}. Set a new password here: ${setupUrl}`,
      html: `<p>An administrator reset your password for <strong>${user.operator.companyName}</strong>.</p><p><a href="${setupUrl}">Set a new password</a>. This link expires in 24 hours.</p>`,
    });
    await prisma.auditLog.create({
      data: { userId: req.user?.id || null, action: "OPERATOR_USER_PASSWORD_RESET", entityType: "User", entityId: String(userId), details: { operatorId, reason } },
    });
    const emailStatus = emailResult.skipped ? "SKIPPED" : emailResult.sent ? "SENT" : "FAILED";
    res.json({
      message: emailStatus === "SENT"
        ? `Password setup link sent to ${user.email}.`
        : `Password setup email was ${emailStatus.toLowerCase()}. Check email configuration and email logs.`,
      emailStatus,
    });
  } catch (err) {
    next(err);
  }
}