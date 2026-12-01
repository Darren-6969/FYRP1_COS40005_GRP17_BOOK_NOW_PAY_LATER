import prisma from "../config/db.js";
import { generateInvoiceForBooking } from "./invoice_service.js";
import { calculatePaymentDeadline } from "./payment_deadline_service.js";
import { assertOperatorTierPublished } from "./platform_policy_service.js";
import { notifyCustomerByBooking } from "./notification_email_service.js";
import { invoiceSentTemplate } from "./email_templates.js";
import { parseMalaysiaLocalDateTime } from "../utils/datetime.js";
import { createAuditLog } from "./log_service.js";
import {
  buildAcceptedScheduleEntries,
  createPaymentScheduleEntries,
} from "./payment_schedule_entry_service.js";
import { depositFor } from "./car_pricing_service.js";
import { transitionBookingStatus } from "./booking_status_service.js";
import { assertBookingStockHeld } from "./car_availability_service.js";
import { getDefaultCreditProfile } from "./customer_credit_service.js";
import {
  applyDownPaymentFloor,
  getPlatformSettings,
  isCreditTierPolicyEnabled,
} from "./platform_settings_service.js";

const ACCEPTABLE_STATUSES = [
  "PENDING",
  "ALTERNATIVE_SUGGESTED",
];

/*
 * The price a car booking was quoted at, stored by the booking orchestrator.
 * Amounts in it are integer sen. Older and non-car bookings have none.
 */
function quotedPricing(booking) {
  const snapshot = booking.pricingSnapshot;
  if (
    !snapshot ||
    snapshot.unit !== "sen" ||
    !Number.isFinite(Number(snapshot.rentalSen)) ||
    !Number.isFinite(Number(snapshot.totalSen))
  ) {
    return null;
  }
  return snapshot;
}

/*
 * Splits the total into the down payment and the balance.
 *
 * Car bookings follow the pricing rule the customer was shown when booking
 * (car_pricing_service.priceCarRental): the down payment is the percentage of
 * the rental only, and add-ons, overtime and point charges are paid with the
 * balance. At 100% everything is paid up front. When the percentage is the one
 * quoted, the quoted deposit is reused so the amounts match to the sen.
 *
 * Other bookings keep the earlier rule: the percentage of the whole total.
 */
function splitBookingAmount({ snapshot, totalAmount, percent }) {
  if (snapshot) {
    const totalSen = Number(snapshot.totalSen);
    const rentalSen = Number(snapshot.rentalSen);
    const quotedDepositSen = Number(snapshot.depositSen);

    let depositSen;
    if (percent >= 100) {
      depositSen = totalSen;
    } else if (
      percent === Number(snapshot.depositPct) &&
      Number.isFinite(quotedDepositSen)
    ) {
      depositSen = quotedDepositSen;
    } else {
      depositSen = depositFor(rentalSen, percent);
    }

    return {
      downAmount: depositSen / 100,
      finalAmount: (totalSen - depositSen) / 100,
    };
  }

  const downAmount = Number(((totalAmount * percent) / 100).toFixed(2));
  return {
    downAmount,
    finalAmount: Number((totalAmount - downAmount).toFixed(2)),
  };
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

    operator: {
      select: {
        id: true,
        companyName: true,
        email: true,
        phone: true,
        logoUrl: true,
      },
    },

    payment: true,
    receipt: true,
    invoice: true,
  };
}

/**
 * Prepares a booking for payment once an operator (or staff member) accepts it,
 * or once the customer accepts an alternative the operator suggested. Nothing
 * calls this on its own: operators never auto-accept a request.
 *
 * Flow:
 *
 * PENDING
 *   ↓
 * Create payment schedule
 *   ↓
 * Generate invoice
 *   ↓
 * Change booking to PENDING_PAYMENT
 *   ↓
 * Customer can proceed to payment
 */
export async function acceptBookingAndRequestPayment({
  booking,
  actorUserId,
  req,
  downPaymentDueDate = null,
  finalPaymentDueDate = null,
}) {
  console.log("1️⃣ ACCEPT: starting", {
    bookingId: booking?.id,
    bookingCode: booking?.bookingCode,
    status: booking?.status,
  });

  // =========================================================
  // 1. Validate booking status
  // =========================================================
  if (!ACCEPTABLE_STATUSES.includes(booking.status)) {
    const error = new Error(
      `Booking cannot be accepted when status is ${booking.status}`
    );

    error.statusCode = 400;
    throw error;
  }

  console.log(
    "2️⃣ ACCEPT: status check passed",
    booking.status
  );

  // The operator's deadline tier must still be published by the platform.
  await assertOperatorTierPublished(booking.operatorId);

  // =========================================================
  // 2. Calculate general payment deadline
  // =========================================================
  const creditProfile = await prisma.customerCreditProfile.findUnique({
    where: { customerId: booking.customerId },
  });
  // Tiers are recorded from day one, but they change deadlines only while the
  // E17 credit tier policy is on. With it off, every customer gets the Normal
  // schedule: the operator's deposit percentage and deadline tier.
  const recordedTier = creditProfile?.tier || getDefaultCreditProfile(booking.customerId).tier;
  const tierPolicyOn = await isCreditTierPolicyEnabled(
    await getPlatformSettings(),
    booking.operatorId
  );
  const creditTier = tierPolicyOn ? recordedTier : "Normal";
  const paymentDeadline = creditTier === "High Risk"
    ? new Date()
    : await calculatePaymentDeadline(
      booking.operatorId,
      booking.paymentDeadline || null,
      booking.pickupDate
    );

  console.log(
    "3️⃣ ACCEPT: payment deadline",
    paymentDeadline
  );

  // =========================================================
  // 3. Calculate payment amounts
  // =========================================================
  const totalAmount = Number(
  booking.totalAmount
);

const acceptedAt = new Date();

const addonsAmount = Number(
  booking.addonsAmount || 0
);

/*
 * Some older/newly-created bookings may contain
 * rentalAmount = 0.
 *
 * In that case, calculate the rental portion from
 * totalAmount - addonsAmount.
 */
const storedRentalAmount = Number(
  booking.rentalAmount
);

const rentalAmount =
  Number.isFinite(storedRentalAmount) &&
  storedRentalAmount > 0
    ? storedRentalAmount
    : Number(
        (
          totalAmount -
          addonsAmount
        ).toFixed(2)
      );


const operatorConfig =
  await prisma.bNPLConfig.findFirst({
    where: {
      operatorId:
        booking.operatorId,
    },

    orderBy: {
      createdAt: "desc",
    },
  });


/*
 * A car booking keeps the down payment percentage it was quoted at, even if
 * the operator changes the setting before accepting.
 */
const snapshot = quotedPricing(booking);
const quotedPercent = Number(snapshot?.depositPct);

const operatorPercent = Number.isFinite(quotedPercent)
  ? quotedPercent
  : Number(
      operatorConfig
        ?.downPaymentPercent ?? 30
    );

// The platform down payment floor applies only while the E17 tier policy is on.
const platformSettings = await getPlatformSettings();
const parsedPercent = applyDownPaymentFloor(
  operatorPercent,
  platformSettings.downPaymentFloorPercent,
  await isCreditTierPolicyEnabled(platformSettings, booking.operatorId)
);


if (
  !Number.isFinite(parsedPercent) ||
  parsedPercent < 0 ||
  parsedPercent > 100
) {
  const error = new Error(
    "downPaymentPercent must be between 0 and 100"
  );

  error.statusCode = 400;
  throw error;
}


/*
 * BNPLB-85:
 * Operator shop setting controls the
 * down-payment percentage.
 *
 * Add-ons remain in the final payment.
 */
const { downAmount, finalAmount } = splitBookingAmount({
  snapshot,
  totalAmount,
  percent: parsedPercent,
});


console.log(
  "BNPLB-85 PAYMENT SPLIT",
  {
    bookingId: booking.id,
    operatorId:
      booking.operatorId,

    totalAmount,
    addonsAmount,
    storedRentalAmount,
    rentalAmount,

    savedDownPaymentPercent:
      operatorConfig
        ?.downPaymentPercent,

    parsedPercent,

    downAmount,
    finalAmount,
  }
);

  // =========================================================
  // 4. Calculate payment schedule
  // =========================================================

  /*
   * Default down-payment deadline:
   * normally 24 hours after acceptance.
   */
  const defaultDownDueDate = creditTier === "High Risk"
    ? acceptedAt
    : creditTier === "Caution"
      ? new Date(acceptedAt.getTime() + 12 * 60 * 60 * 1000)
      : new Date(acceptedAt.getTime() + 24 * 60 * 60 * 1000);

  /*
   * Default final-payment deadline:
   * - Normal: the platform deadline tier the operator selected
   *   (paymentDeadline, already capped before pickup).
   * - Caution: 24 hours before pickup.
   * - High Risk: due straight away, with the down payment.
   */
  const defaultFinalDueDate = creditTier === "High Risk"
    ? defaultDownDueDate
    : creditTier === "Caution" && booking.pickupDate
      ? new Date(
          new Date(booking.pickupDate).getTime() -
            24 * 60 * 60 * 1000
        )
      : new Date(paymentDeadline);

  let downDue = downPaymentDueDate
    ? parseMalaysiaLocalDateTime(downPaymentDueDate)
    : defaultDownDueDate;

  let requestedFinalDue = finalPaymentDueDate
    ? parseMalaysiaLocalDateTime(finalPaymentDueDate)
    : defaultFinalDueDate;

  /*
   * Short-lead booking:
   *
   * If pickup is less than or equal to 48 hours away,
   * the normal 24-hour schedule may produce deadlines
   * after pickup.
   *
   * In that case, use the calculated booking payment
   * deadline instead.
   */
  const pickupTime = booking.pickupDate
    ? new Date(booking.pickupDate).getTime()
    : null;

  const now = Date.now();

  const shortLeadBooking =
    pickupTime &&
    pickupTime - now <=
      2 * 24 * 60 * 60 * 1000;

  if (shortLeadBooking) {
    downDue = new Date(paymentDeadline);
    requestedFinalDue = new Date(paymentDeadline);
  }

  let finalDue =
    requestedFinalDue &&
    downDue &&
    requestedFinalDue < downDue
      ? downDue
      : requestedFinalDue;

  /*
   * Ensure both due dates are still in the future.
   */
  const currentTime = new Date();

  if (
    !downDue ||
    !finalDue ||
    (creditTier !== "High Risk" && downDue <= currentTime) ||
    (creditTier !== "High Risk" && finalDue <= currentTime)
  ) {
    const error = new Error(
      "Payment due dates must be valid future dates"
    );

    error.statusCode = 400;
    throw error;
  }

  console.log("4️⃣ ACCEPT: payment schedule", {
    bookingId: booking.id,
    totalAmount,
    downPaymentPercent: parsedPercent,
    downAmount,
    finalAmount,
    paymentDeadline,
    downDue,
    finalDue,
    pickupDate: booking.pickupDate,
    shortLeadBooking,
  });

  // A part with nothing to pay is settled when the schedule is created, so
  // the customer is only ever asked for the part that carries an amount and
  // the existing PAID / PARTIALLY_PAID rules still apply.
  const downSettled =
  downAmount <= 0;

  const finalSettled =
    finalAmount <= 0;

  const zeroParts = {
    downPaymentStatus:
      downSettled
        ? "PAID"
        : "UNPAID",

    finalPaymentStatus:
      finalSettled
        ? "PAID"
        : "UNPAID",

    downPaymentPaidAt:
      downSettled
        ? acceptedAt
        : null,

    finalPaymentPaidAt:
      finalSettled
        ? acceptedAt
        : null,

    /*
    * RM0 does not mean the customer
    * has actually paid money.
    *
    * Overall payment only starts as
    * PAID when both parts are zero.
    */
    status:
      downSettled &&
      finalSettled
        ? "PAID"
        : "UNPAID",
  };

  // =========================================================
  // 5. Payment + invoice + booking update transaction
  // =========================================================
  const result = await prisma.$transaction(
    async (tx) => {
      // No overselling: recheck the booking's stock under the listing lock
      // before any payment or status change.
      await assertBookingStockHeld(tx, booking.id);

      console.log(
        "5️⃣ ACCEPT: creating payment"
      );

      const payment = await tx.payment.upsert({
        where: {
          bookingId: booking.id,
        },

        update: {
          amount: booking.totalAmount,

          method:
            booking.payment?.method ||
            "PENDING",

          status: zeroParts.status,

          downPaymentAmount: downAmount,
          finalPaymentAmount: finalAmount,

          downPaymentDueDate: downDue,
          finalPaymentDueDate: finalDue,

          downPaymentStatus: zeroParts.downPaymentStatus,
          finalPaymentStatus: zeroParts.finalPaymentStatus,

          downPaymentPaidAt: zeroParts.downPaymentPaidAt,
          finalPaymentPaidAt: zeroParts.finalPaymentPaidAt,

          downPaymentTransactionId: null,
          finalPaymentTransactionId: null,
        },

        create: {
          bookingId: booking.id,

          amount: booking.totalAmount,

          method: "PENDING",

          status: zeroParts.status,

          downPaymentAmount: downAmount,
          finalPaymentAmount: finalAmount,

          downPaymentDueDate: downDue,
          finalPaymentDueDate: finalDue,

          downPaymentStatus: zeroParts.downPaymentStatus,
          finalPaymentStatus: zeroParts.finalPaymentStatus,
          downPaymentPaidAt: zeroParts.downPaymentPaidAt,
          finalPaymentPaidAt: zeroParts.finalPaymentPaidAt,
        },
      });

      await tx.paymentScheduleEntry.deleteMany({
        where: { bookingId: booking.id, status: "DUE" },
      });
      
      /*
       * The schedule mirrors the Payment row just written: same amounts,
       * same due dates. The licence entry (car rentals only) shares the
       * balance due date.
       */
      const scheduleEntries =
        await createPaymentScheduleEntries(
          booking,
          {
            database: tx,
            entries: buildAcceptedScheduleEntries({
              downAmount,
              downDue,
              finalAmount,
              finalDue,
              requiresLicence:
                booking.serviceType === "CAR_RENTAL",
            }),
          }
        );

      console.log(
        "6️⃣ ACCEPT: payment created",
        {
          paymentId: payment.id,
          status: payment.status,
        }
      );

      // =====================================================
      // Generate invoice
      // =====================================================
      const invoice =
        await generateInvoiceForBooking(
          booking.id,
          booking.totalAmount,
          tx,
          {
            status: "SENT",
          }
        );

      console.log(
        "7️⃣ ACCEPT: invoice created",
        {
          invoiceId: invoice.id,
          invoiceNo: invoice.invoiceNo,
        }
      );

      // =====================================================
      // Change booking to PENDING_PAYMENT
      // =====================================================
      console.log(
        "8️⃣ ACCEPT: changing booking to PENDING_PAYMENT"
      );

      // Through the status service, so the move is recorded in the
      // booking's status history (PENDING or ALTERNATIVE_SUGGESTED to
      // PENDING_PAYMENT).
      await transitionBookingStatus({
        bookingId: booking.id,
        newStatus: "PENDING_PAYMENT",
        actorId: actorUserId || null,
        remark:
          booking.status === "ALTERNATIVE_SUGGESTED"
            ? "Customer accepted the suggested alternative; payment requested."
            : "Booking accepted; payment requested.",
        database: tx,
        extraData: {
          paymentDeadline,
        },
      });

      const updatedBooking =
        await tx.booking.findUnique({
          where: {
            id: booking.id,
          },

          include: includeBookingRelations(),
        });

      console.log(
        "9️⃣ ACCEPT: booking updated",
        {
          bookingId: updatedBooking.id,
          bookingCode:
            updatedBooking.bookingCode,
          status:
            updatedBooking.status,
        }
      );

      // =====================================================
      // Audit log
      // =====================================================
      await createAuditLog({
        req,
        userId: actorUserId,
        action: "BOOKING_ACCEPTED",
        entityType: "Booking",
        entityId: booking.id,
        before: {
          status: booking.status,
          downPaymentPercent: null,
          downPaymentAmount: booking.payment?.downPaymentAmount ?? null,
          discountAmount: booking.discountAmount,
        },
        after: {
          status: updatedBooking.status,
          downPaymentPercent: parsedPercent,
          downPaymentAmount: downAmount,
          finalPaymentAmount: finalAmount,
          paymentDeadline,
        },
        details: {
            previousStatus:
              booking.status,

            status:
              "PENDING_PAYMENT",

            paymentId:
              payment.id,

            paymentDeadline,

            downPaymentPercent:
              parsedPercent,

            downPaymentAmount:
              downAmount,

            finalPaymentAmount:
              finalAmount,

            downPaymentDueDate:
              downDue,

            finalPaymentDueDate:
              finalDue,

            invoiceId:
              invoice.id,

            invoiceNo:
              invoice.invoiceNo,
        },
      }, tx);

      return {
        booking: updatedBooking,
        payment,
        invoice,
        scheduleEntries,
      };
    },
    {
      timeout: 15000,
    }
  );

  const updatedBooking = result.booking;
  const payment = result.payment;
  const invoice = result.invoice;

  // =========================================================
  // 6. Customer notification
  // =========================================================
  const customerPaymentUrl = `${
    process.env.FRONTEND_URL ||
    "http://localhost:5173"
  }/customer/checkout/${booking.id}`;

  const emailConfig =
    await prisma.bNPLConfig.findFirst({
      where: {
        operatorId:
          booking.operatorId,
      },

      orderBy: {
        createdAt: "desc",
      },
    });

  try {
    await notifyCustomerByBooking({
      booking: updatedBooking,

      title:
        "Booking accepted - payment due",

      message: `Your booking ${
        updatedBooking.bookingCode ||
        updatedBooking.id
      } has been accepted. Please complete payment before the deadline.`,

      type:
        "BOOKING_ACCEPTED_PAYMENT_AVAILABLE",

      emailSubject: `Booking Accepted - Payment Due - ${
        updatedBooking.bookingCode ||
        updatedBooking.id
      }`,

      emailHtml:
        invoiceSentTemplate({
          invoice,

          booking:
            updatedBooking,

          customerUrl:
            customerPaymentUrl,

          paymentInstructions:
            emailConfig?.manualPaymentNote,

          emailFooterText:
            emailConfig?.emailFooterText,

          title: "Booking Accepted - Payment Due",
        }),
    });

    console.log(
      "🔟 ACCEPT: customer notified",
      {
        bookingId:
          updatedBooking.id,
      }
    );
  } catch (notificationError) {
    /*
     * Do NOT undo a successfully created booking/payment
     * just because email/notification delivery failed.
     */
    console.error(
      "⚠️ ACCEPT: customer notification failed",
      {
        bookingId:
          updatedBooking.id,
        message:
          notificationError.message,
      }
    );
  }

  console.log(
    "✅ ACCEPT COMPLETE",
    {
      bookingId:
        updatedBooking.id,

      bookingCode:
        updatedBooking.bookingCode,

      bookingStatus:
        updatedBooking.status,

      paymentStatus:
        payment.status,

      invoiceId:
        invoice.id,
    }
  );

  return {
    booking:
      updatedBooking,

    payment,

    invoice,
  };
}