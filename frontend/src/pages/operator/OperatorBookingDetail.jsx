import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";

import {
  operatorService,
  formatOperatorMoney,
  formatOperatorDateTime,
  operatorStatusClass,
  operatorStatusLabel,
} from "../../services/operator_service";

import OfferModal from "../../components/operator/OfferModal";
import RejectBookingModal from "../../components/operator/RejectBookingModal";
import { DateTimePicker } from "../../components/common/DatePicker";
import OperatorCancelDialog from "../../components/operator/OperatorCancelDialog";
import OperatorRefundCard from "../../components/operator/OperatorRefundCard";
import { pickupHasPassed, statusLabel } from "../../utils/customerUtils";

import {
  carTitle,
  depositLabel,
  formatSen,
  licenceIssuedInLabel,
  priceBreakdownRows,
  rentalDurationText,
  timeLeft,
} from "../../components/booking/carBookingParts";

import TourBookingPanel from "../../components/booking/TourBookingPanel";
import { DriverJobPanel, OperatorCarDriverSection } from "../../components/booking/DriverPanels";
import BookingAttentionBanner from "../../components/operator/BookingAttentionBanner";
import BookingDocumentsChecklist from "../../components/operator/BookingDocumentsChecklist";
import OperatorCounterVerification from "../../components/operator/OperatorCounterVerification";

export default function OperatorBookingDetail() {
  const { id } = useParams();

  const [booking, setBooking] = useState(null);
  const [timeline, setTimeline] = useState([]);

  const [showAlternative, setShowAlternative] =
  useState(false);

  const [showReject, setShowReject] =
  useState(false);

  const [showPaymentDeadline, setShowPaymentDeadline] =
    useState(false);

  const [showCancel, setShowCancel] =
    useState(false);

  const [loading, setLoading] =
    useState(true);

  const [actionLoading, setActionLoading] =
    useState("");

  const [error, setError] =
    useState("");

  const [showReturn, setShowReturn] =
    useState(false);

  // =========================================================
  // Load booking
  // =========================================================
  const loadBooking = async () => {
    try {
      setLoading(true);
      setError("");

      const res =
        await operatorService.getBookingById(id);

      setBooking(res.data.booking);
      setTimeline(res.data.timeline || []);
    } catch (err) {
      setError(
        err.response?.data?.message ||
          "Failed to load booking"
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadBooking();
  }, [id]);

  // Clock for the response countdown on car booking requests.
  const [now, setNow] =
    useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(
      () => setNow(Date.now()),
      30000
    );

    return () => clearInterval(timer);
  }, []);

  const handleBookingDecision = async (action) => {
  try {
    if (
      action === "reject" &&
      !window.confirm(
        "Are you sure you want to reject this booking?"
      )
    ) {
      return;
    }

    // Accepting a request with a requested location provides that location
    // at no charge (Module 4), so make sure that is what the operator means.
    if (
      action === "accept" &&
      canQuoteLocationCharge &&
      !window.confirm(
        `Accept and provide ${requestedPlacesText} at no extra charge? To charge for it, choose Make an offer instead.`
      )
    ) {
      return;
    }

    setActionLoading(action);

    if (action === "accept") {
      await operatorService.acceptBooking(id);
    }

    if (action === "reject") {
      await operatorService.rejectBooking(id);
    }

    await loadBooking();
  } catch (err) {
    alert(acceptErrorText(err));
  } finally {
    setActionLoading("");
  }
};

  // =========================================================
  // Handover
  // Backend/service will be added in Step 2
  // =========================================================
  const handleHandover = async () => {
    try {
      setActionLoading("handover");

      if (!operatorService.handoverBooking) {
        alert(
          "Handover backend API will be connected in the next step."
        );
        return;
      }

      await operatorService.handoverBooking(id);

      await loadBooking();
    } catch (err) {
      alert(
        err.response?.data?.message ||
          "Failed to hand over booking"
      );
    } finally {
      setActionLoading("");
    }
  };

  // =========================================================
  // Loading
  // =========================================================
  if (loading) {
    return (
      <div className="operator-page">
        <div className="operator-card">
          Loading booking details...
        </div>
      </div>
    );
  }

  // =========================================================
  // Error
  // =========================================================
  if (error || !booking) {
    return (
      <div className="operator-page">
        <div className="operator-alert danger">
          {error || "Booking not found"}

          <button
            type="button"
            onClick={loadBooking}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  // =========================================================
  // Booking/payment status
  // =========================================================
  const bookingStatus = String(
    booking.status || ""
  ).toUpperCase();

  const canAcceptReject =
  bookingStatus === "PENDING";

  const bookingDetails =
    booking.bookingDetails || {};

  // Public platform car bookings carry a car view built from the pricing
  // snapshot (same data the customer sees). Null for tour and host bookings.
  const car = booking.car || null;
  const carPricing = car?.pricing || null;
  const carListing = car?.listing || null;
  const driver =
    car?.driver ||
    bookingDetails.driver ||
    null;
  const contact =
    car?.contact ||
    bookingDetails.contact ||
    null;

  const responseDueAt =
    bookingStatus === "PENDING"
      ? car?.responseDueAt || null
      : null;

  const priceRows =
    priceBreakdownRows(carPricing);

  const chauffeur =
    bookingDetails.chauffeur || {};

  const chauffeurRequested =
    chauffeur.requested === true;

  const chauffeurNote =
    chauffeur.note || "";

    const selectedAddons =
      Array.isArray(
        booking.addons
      )
        ? booking.addons
        : [];

  const paymentStatus = String(
    booking.payment?.status || ""
  ).toUpperCase();

  const isClosed = [
    "COMPLETED",
    "CANCELLED",
    "OVERDUE",
    "REJECTED",
  ].includes(bookingStatus);

  // Tours: accept or reject only (no alternative tours yet).
  const canSuggestAlternative =
  bookingStatus === "PENDING" &&
  !booking.alternativeUsed &&
  !booking.tour &&
  !booking.driverJob;

  // Module 4: a customer-requested location is free until the operator
  // prices it. The operator can quote a charge, accept as is (no charge) or
  // reject, while the request is waiting and no offer has been sent.
  const requestedLocation =
    carPricing?.requestedLocation ||
    car?.requestedLocation ||
    null;

  const requestedDropoffLocation =
    carPricing?.requestedDropoffLocation ||
    car?.requestedDropoffLocation ||
    null;

  // "pickup at Vivacity and drop-off at Hilton", for the accept prompt.
  const requestedPlacesText = [
    requestedLocation &&
      (requestedDropoffLocation || carPricing?.dropoffPoint?.id !== "requested"
        ? `pickup at "${requestedLocation}"`
        : `pickup and return at "${requestedLocation}"`),
    requestedDropoffLocation &&
      `drop-off at "${requestedDropoffLocation}"`,
  ]
    .filter(Boolean)
    .join(" and ");

  const canQuoteLocationCharge =
    Boolean(car) &&
    Boolean(requestedLocation || requestedDropoffLocation) &&
    canSuggestAlternative;

  // The offer the customer is looking at, when it carries charges for the
  // places they asked for (with or without another car or new dates).
  const pendingLocationCharge =
    bookingStatus === "ALTERNATIVE_SUGGESTED" &&
    car?.alternative?.pricing?.quote?.locationChargeSen
      ? car.alternative.pricing
      : null;

  // =========================================================
  // Handover
  //
  // FR-OP-002: handover needs the balance paid and the driving
  // licence verified, which the backend records as
  // READY_FOR_PICKUP. A PAID booking is still waiting for the
  // licence, so the page says so instead of offering a button
  // the backend would refuse.
  // =========================================================
  const canHandover =
    bookingStatus === "READY_FOR_PICKUP";

  const counter = bookingDetails.counterVerification;

  // The backend works this out (operator decision, else the driver's
  // licence country) so the page and the handover check always agree.
  const permitRequired =
    typeof booking.internationalPermitRequired === "boolean"
      ? booking.internationalPermitRequired
      : bookingDetails.internationalPermitRequired === true ||
        (
          bookingDetails.internationalPermitRequired == null &&
          bookingDetails.driver?.internationalPermitRequired === true
        );

  const counterCompleted =
    counter?.identityMatched === true &&
    counter?.licenceSighted === true &&
    counter?.permitRequired === permitRequired &&
    (!permitRequired || counter?.permitSighted === true);

  const awaitingLicenceForHandover =
    bookingStatus === "PAID";

  // =========================================================
  // Return
  //
  // Supports either status name while backend is being
  // implemented.
  // =========================================================
  const canReturn =
  bookingStatus === "IN_PROGRESS";

  // =========================================================
  // Payment deadline
  // =========================================================
  const canEditDeadline =
    bookingStatus === "PENDING_PAYMENT" &&
    paymentStatus !== "PAID" &&
    !isClosed;

  // =========================================================
  // Cancellation
  //
  // Operator may withdraw a confirmed booking.
  // Cancellation reason will be mandatory.
  // =========================================================
  // The operator can cancel from acceptance until pickup time, with a reason.
  // An overdue booking can be cancelled too; its refund follows the deposit
  // rule rather than refunding everything. Before acceptance they Reject.
  const canCancel =
    [
      "ACCEPTED",
      "PENDING_PAYMENT",
      "CONFIRMED",
      "PAID",
      "READY_FOR_PICKUP",
      "OVERDUE",
    ].includes(bookingStatus) &&
    !pickupHasPassed(booking);

  const shouldShowPaymentVerificationLink =
    [
      "PENDING_VERIFICATION",
      "DOWN_PAYMENT_PENDING_VERIFICATION",
      "FINAL_PAYMENT_PENDING_VERIFICATION",
    ].includes(paymentStatus);

  // =========================================================
  // Licence information
  //
  // Flexible field lookup for now.
  // Once we inspect your backend/customer schema,
  // we can use the exact field names.
  // =========================================================
  const licenceStatus =
    booking.customer?.licenceVerificationStatus ||
    booking.customer?.licenseVerificationStatus ||
    booking.customer?.licenceStatus ||
    booking.customer?.licenseStatus ||
    booking.customer?.drivingLicence?.status ||
    booking.customer?.drivingLicense?.status ||
    "NOT_SUBMITTED";

  const paidToDate =
  (
    booking.payment
      ?.downPaymentStatus === "PAID"
      ? Number(
          booking.payment
            ?.downPaymentAmount || 0
        )
      : 0
  ) +
  (
    booking.payment
      ?.finalPaymentStatus === "PAID"
      ? Number(
          booking.payment
            ?.finalPaymentAmount || 0
        )
      : 0
  );

  const hasAnyAction =
    canAcceptReject ||
    canSuggestAlternative ||
    canHandover ||
    awaitingLicenceForHandover ||
    canReturn ||
    canEditDeadline ||
    canCancel ||
    shouldShowPaymentVerificationLink;

  const attentionItems = buildAttentionItems({
    booking,
    bookingStatus,
    canAcceptReject,
    canQuoteLocationCharge,
    responseDueAt,
    shouldShowPaymentVerificationLink,
    licenceStatus,
    permitRequired,
  });

  return (
    <div className="operator-page">

      {/* =====================================================
          Back
      ====================================================== */}
      <div className="operator-detail-top">
        <Link to="/operator/bookings">
          ‹ Back to Bookings
        </Link>
      </div>

      {/* Everything waiting for the operator on this booking. */}
      <BookingAttentionBanner items={attentionItems} />

      {/* =====================================================
    Compact Booking Header
====================================================== */}
<section className="booking-clean-header">
  <div>
    <div className="booking-clean-title-row">
      <div>
        <h1>
          {booking.bookingCode ||
            `BNPL-${String(
              booking.id
            ).padStart(4, "0")}`}
        </h1>

        <p className="booking-clean-vehicle">
          {carTitle(carListing) ||
            booking.serviceName ||
            "-"}
        </p>
      </div>

      <span
        className={`operator-status ${operatorStatusClass(
          booking.status
        )}`}
      >
        {operatorStatusLabel(
          booking.status
        )}
      </span>
    </div>

    <div className="booking-clean-meta">
      <span>
        {booking.customer?.name || "-"}
      </span>

      <span>•</span>

      <span>
        {formatOperatorDateTime(
          booking.pickupDate
        )}
      </span>

      <span>→</span>

      <span>
        {formatOperatorDateTime(
          booking.returnDate
        )}
      </span>

      {booking.location && (
        <>
          <span>•</span>
          <span>
            {booking.location}
          </span>
        </>
      )}
    </div>

    <p className="booking-clean-created">
      Created{" "}
      {formatOperatorDateTime(
        booking.createdAt
      )}
    </p>

    {responseDueAt && (
      <p
        className="booking-clean-created"
        role="status"
      >
        <strong>
          Respond by{" "}
          {formatOperatorDateTime(
            responseDueAt
          )}{" "}
          ({timeLeft(responseDueAt, now)})
        </strong>
        {car.autoRejectOnTimeout
          ? ". If you don't, the request is rejected automatically and the car is released."
          : ". Auto-reject is off, so the request stays open until you answer."}
      </p>
    )}
  </div>
</section>


{/* =====================================================
    Main Layout
====================================================== */}
<div className="booking-clean-layout">

  {/* ===================================================
      LEFT - ONE MAIN CARD
  ==================================================== */}
  <main className="booking-clean-main">

    <section className="operator-card booking-clean-details">

      <div className="booking-clean-card-title">
        <div>
          <span>Booking</span>
          <h2>Booking Details</h2>
        </div>
      </div>


      <TourBookingPanel booking={booking} variant="operator" />
      <DriverJobPanel booking={booking} variant="operator" />

      {/* =========================
          Trip
      ========================== */}
      <div className="booking-clean-section">
        <h3>Trip</h3>

        <div className="booking-clean-trip-grid">

        {carListing && (
          <div>
            <span>
              Car
            </span>

            <strong>
              {carTitle(carListing)}
            </strong>

            {(carListing.transmission ||
              carListing.seats) && (
              <small className="booking-clean-location-note">
                {[
                  carListing.transmission,
                  carListing.seats
                    ? `${carListing.seats} seats`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            )}
          </div>
        )}

        {carListing?.branch && (
          <div>
            <span>
              Branch
            </span>

            <strong>
              {carListing.branch.name}
            </strong>

            {carListing.branch.address && (
              <small className="booking-clean-location-note">
                {carListing.branch.address}
              </small>
            )}
          </div>
        )}

        {carPricing && (
          <div>
            <span>
              Duration
            </span>

            <strong>
              {rentalDurationText(
                carPricing
              )}
            </strong>
          </div>
        )}

        <div>
          <span>
            Pickup / Check-in
          </span>

          <strong>
            {formatOperatorDateTime(
              booking.pickupDate
            )}
          </strong>
        </div>

        <div>
          <span>
            Return / Check-out
          </span>

          <strong>
            {formatOperatorDateTime(
              booking.returnDate
            )}
          </strong>
        </div>
        
        {booking.returnedAt && (
        <>
          <div>
            <span>
              Actual Return
            </span>

            <strong>
              {formatOperatorDateTime(
                booking.returnedAt
              )}
            </strong>
          </div>

          <div>
            <span>
              Late Return
            </span>

            <strong>
              {booking.lateReturnHours > 0
                ? `${booking.lateReturnHours} chargeable hour${
                    booking.lateReturnHours ===
                    1
                      ? ""
                      : "s"
                  }`
                : "On time"}
            </strong>
          </div>

          {Number(
            booking.lateReturnCharge
          ) > 0 && (
            <div>
              <span>
                Late Return Charge
              </span>

              <strong>
                {formatOperatorMoney(
                  booking.lateReturnCharge
                )}
                {" · "}
                {booking.lateReturnPaidAt
                  ? "Paid at counter"
                  : "Payment pending"}
              </strong>
            </div>
          )}
        </>
      )}

        <div>
          <span>
            Pickup Point
          </span>

          <strong>
            {requestedLocation
              ? `Requested: ${requestedLocation}`
              : booking.pickupPoint?.label ||
                carPricing?.pickupPoint?.label ||
                "-"}
          </strong>

          {canQuoteLocationCharge && (
              <small className="booking-clean-location-note">
                <span className="operator-status warning">
                  Needs a charge
                </span>{" "}
                {requestedLocation && requestedDropoffLocation
                  ? "Customer-requested pickup and drop-off places"
                  : requestedDropoffLocation
                    ? "Customer-requested drop-off place"
                    : "Customer-requested place"}
                , no charge quoted yet.{" "}
                <button
                  type="button"
                  className="operator-link-btn"
                  disabled={!!actionLoading || !counterCompleted}
                  onClick={() =>
                    setShowAlternative(true)
                  }
                >
                  Make an offer
                </button>
              </small>
            )}

          {pendingLocationCharge && (
              <small className="booking-clean-location-note">
                <span className="operator-status info">
                  Offer sent
                </span>{" "}
                {formatSen(
                  pendingLocationCharge.quote
                    ?.locationChargeSen
                )}{" "}
                for the requested place, new total{" "}
                {formatSen(
                  pendingLocationCharge.totalSen
                )}
                . Waiting for the customer to accept or
                decline.
              </small>
            )}

          {booking.pickupPoint?.address && (
            <small className="booking-clean-location-note">
              {booking.pickupPoint.address}
            </small>
          )}
        </div>

        <div>
          <span>
            Drop-off Point
          </span>

          <strong>
            {requestedDropoffLocation
              ? `Requested: ${requestedDropoffLocation}`
              : requestedLocation &&
                  carPricing?.dropoffPoint?.id === "requested"
                ? "Same as pickup"
                : booking.dropoffPoint?.label ||
                  carPricing?.dropoffPoint?.label ||
                  "-"}
          </strong>

          {booking.dropoffPoint?.address && (
            <small className="booking-clean-location-note">
              {booking.dropoffPoint.address}
            </small>
          )}
        </div>

        <div>
          <span>
            Branch / Area
          </span>

          <strong>
            {booking.location || "-"}
          </strong>
        </div>

        <div>
          <span>
            Payment Deadline
          </span>

          <strong>
            {formatOperatorDateTime(
              booking.paymentDeadline
            )}
          </strong>
        </div>

      </div>
      </div>


      {car?.alternative && (
        <div className="booking-clean-section">
          <h3>Offer Sent</h3>

          <div className="booking-clean-licence-details">
            <InfoRow
              label="Car"
              value={
                carTitle(car.alternative.listing) ||
                booking.alternativeServiceName ||
                "-"
              }
            />

            <InfoRow
              label="Dates"
              value={`${formatOperatorDateTime(
                car.alternative.pickupAt
              )} → ${formatOperatorDateTime(
                car.alternative.returnAt
              )}`}
            />

            <InfoRow
              label="Quoted Total"
              value={formatSen(
                car.alternative.pricing?.totalSen
              )}
            />

            <InfoRow
              label="Status"
              value="Waiting for the customer to accept or decline"
            />
          </div>
        </div>
      )}

      {/* =========================
          Customer
      ========================== */}
      <div className="booking-clean-section">
        <h3>Customer</h3>

        <div className="booking-clean-customer">
          {booking.customer?.profileImageUrl ? (
            <img
              className="operator-avatar-large is-photo"
              src={booking.customer.profileImageUrl}
              alt={`${booking.customer?.name || "Customer"}'s profile picture`}
            />
          ) : (
            <div className="operator-avatar-large" aria-hidden="true">
              {(booking.customer?.name ||
                "C").charAt(0).toUpperCase()}
            </div>
          )}

          <div>
            <strong>
              {booking.customer?.name ||
                "-"}
            </strong>

            <p>
              {booking.customer?.email ||
                "-"}
            </p>
          </div>
        </div>

        {(driver || contact?.phone) && (
          <div className="booking-clean-licence-details">

            {contact?.phone && (
              <InfoRow
                label="Phone"
                value={contact.phone}
              />
            )}

            {driver?.fullName && (
              <InfoRow
                label="Driver"
                value={
                  driver.isBooker
                    ? `${driver.fullName} (the booker)`
                    : driver.fullName
                }
              />
            )}

            {driver?.licenceIssuedIn && (
              <InfoRow
                label="Licence Issued In"
                value={licenceIssuedInLabel(
                  driver.licenceIssuedIn
                )}
              />
            )}

          </div>
        )}

      </div>

      {/* An independent driver on this car: their licence check. */}
      <OperatorCarDriverSection booking={booking} onChanged={loadBooking} />

      {/* Licence and IDP: status, view, approve or reject. */}
      <BookingDocumentsChecklist
        key={booking.id}
        booking={booking}
        onUpdated={loadBooking}
      />

      <OperatorCounterVerification
        booking={booking}
        onUpdated={loadBooking}
      />

      {/* =========================
          Add-ons
      ========================== */}
      <div className="booking-clean-section">
        <h3>
          Add-ons & Requests
        </h3>

        <div className="booking-clean-addon-list">

          {!selectedAddons.length && (
            <div className="booking-clean-simple-row">
              <span>
                Paid Add-ons
              </span>

              <strong>
                None selected
              </strong>
            </div>
          )}

          {selectedAddons.map(
            (addon) => (
              <div
                key={addon.id}
                className="booking-clean-addon-row"
              >
                <div>
                  <strong>
                    {addon.name}
                  </strong>

                  <span>
                    {formatOperatorMoney(
                      addon.unitPrice
                    )}

                    {addon.unit ===
                    "PER_DAY"
                      ? " / day"
                      : " / booking"}

                    {addon.quantity > 1
                      ? ` × ${addon.quantity}`
                      : ""}
                  </span>
                </div>

                <strong className="booking-clean-addon-price">
                  {formatOperatorMoney(
                    addon.totalPrice
                  )}
                </strong>
              </div>
            )
          )}

          {/* Independent driver (Phase 4). Details and the licence check
              are in the Independent driver section above. */}
          {car && (
            <div className="booking-clean-simple-row">
              <span>
                Independent driver
              </span>

              <strong>
                {independentDriverText(car.independentDriver)}
              </strong>
            </div>
          )}

          {/* The chauffeur request was removed from the booking form; older
              bookings that asked for one still show it. */}
          {chauffeurRequested && (
            <div className="booking-clean-simple-row">
              <span>
                Chauffeur
              </span>

              <strong>
                Requested
              </strong>
            </div>
          )}

          {chauffeurRequested && (
            <div className="booking-clean-note">
              <span>
                Customer note
              </span>

              <p>
                {chauffeurNote ||
                  "No note provided."}
              </p>

              <small>
                Chauffeur pricing is
                arranged separately and
                is not included in the
                booking total.
              </small>
            </div>
          )}

        </div>
      </div>


      {/* =========================
          Timeline
      ========================== */}
      <div className="booking-clean-section booking-clean-section-last">
        <h3>
          Activity
        </h3>

        <div className="booking-clean-activity">

          {timeline.map(
            (item) => (
              <div
                key={item.id}
                className="booking-clean-activity-row"
              >
                <span className="booking-clean-dot" />

                <div>
                  <strong>
                    {operatorStatusLabel(
                      item.action
                    )}
                  </strong>

                  <p>
                    {formatOperatorDateTime(
                      item.createdAt
                    )}
                  </p>
                </div>
              </div>
            )
          )}

          {!timeline.length && (
            <p className="booking-clean-muted">
              No activity recorded yet.
            </p>
          )}

        </div>
      </div>

    </section>
  </main>


  {/* ===================================================
      RIGHT SIDEBAR
  ==================================================== */}
  <aside className="booking-clean-sidebar">

    {/* Payment */}
    <section className="operator-card booking-clean-side-card">

      <div className="booking-clean-side-head">
        <div>
          <span>Payment</span>
          <h2>
            Payment Summary
          </h2>
        </div>

        <span
          className={`operator-status ${operatorStatusClass(
            booking.payment?.status ||
              "UNPAID"
          )}`}
        >
          {operatorStatusLabel(
            booking.payment?.status ||
              "UNPAID"
          )}
        </span>
      </div>

      <div className="booking-clean-total">
        <span>
          Total Booking Amount
        </span>

        <strong>
          {formatOperatorMoney(
            booking.payment?.amount ||
              booking.totalAmount
          )}
        </strong>

        <small>
          {formatOperatorMoney(
            paidToDate
          )}{" "}
          paid to date
        </small>
      </div>

      {carPricing && priceRows.length > 0 && (
        <div className="booking-clean-payment-lines">

          {priceRows.map((row) => (
            <InfoRow
              key={row.label}
              label={row.label}
              value={formatSen(
                row.amountSen
              )}
            />
          ))}

          <InfoRow
            label="Total"
            value={formatSen(
              carPricing.totalSen
            )}
            strong
          />

        </div>
      )}

      {carPricing && !booking.payment && (
        <div className="booking-clean-payment-lines">

          <InfoRow
            label={depositLabel(
              carPricing
            )}
            value={formatSen(
              carPricing.depositSen
            )}
          />

          <InfoRow
            label="Balance"
            value={formatSen(
              carPricing.balanceSen
            )}
          />

          <small className="booking-clean-location-note">
            Quoted when the customer booked. Payment is requested
            only after you accept.
            {(carPricing.requestedLocation ||
              carPricing.requestedDropoffLocation) &&
            !(carPricing.pickupPoint?.requested && carPricing.pickupFeeSen) &&
            !(carPricing.dropoffPoint?.requested && carPricing.dropoffFeeSen)
              ? " The requested place has no charge yet. Quote one, or accept to provide it free."
              : ""}
          </small>

        </div>
      )}

      {(!carPricing || booking.payment) && (
      <div className="booking-clean-payment-lines">

        <InfoRow
          label="Down-payment"
          value={`${operatorStatusLabel(
            booking.payment
              ?.downPaymentStatus ||
              "UNPAID"
          )} · ${formatOperatorMoney(
            booking.payment
              ?.downPaymentAmount
          )}`}
        />

        <InfoRow
          label="Final Payment"
          value={`${operatorStatusLabel(
            booking.payment
              ?.finalPaymentStatus ||
              "UNPAID"
          )} · ${formatOperatorMoney(
            booking.payment
              ?.finalPaymentAmount
          )}`}
        />

        {booking.payment?.method && (
          <InfoRow
            label="Payment Method"
            value={
              booking.payment.method
            }
          />
        )}

        {booking.payment
          ?.transactionId && (
          <InfoRow
            label="Transaction ID"
            value={
              booking.payment
                .transactionId
            }
          />
        )}

      </div>
      )}

    </section>

    <div id="booking-refund">
      <OperatorRefundCard booking={booking} onChanged={loadBooking} />
    </div>

    {/* Actions */}
    <section className="operator-card booking-clean-side-card" id="booking-actions">

      <div className="booking-clean-side-head">
        <div>
          <span>Workflow</span>
          <h2>
            Booking Actions
          </h2>
        </div>
      </div>

      <div className="operator-action-stack">

        {canAcceptReject && (
          <>
            <button
              type="button"
              className="operator-primary-btn"
              disabled={
                !!actionLoading
              }
              onClick={() =>
                handleBookingDecision(
                  "accept"
                )
              }
            >
              {actionLoading ===
              "accept"
                ? "Accepting..."
                : "Accept Booking"}
            </button>

            <button
              type="button"
              className="operator-danger-btn"
              disabled={
                !!actionLoading
              }
              onClick={() =>
                setShowReject(true)
              }
            >
              Reject Booking
            </button>
          </>
        )}

        {canSuggestAlternative && (
          <button
            type="button"
            className="operator-secondary-btn"
            disabled={
              !!actionLoading
            }
            onClick={() =>
              setShowAlternative(
                true
              )
            }
          >
            {car ? "Make an offer" : "Suggest Alternative"}
          </button>
        )}

        {canHandover && (
          <button
            type="button"
            className="operator-primary-btn"
            disabled={
              !!actionLoading
            }
            onClick={
              handleHandover
            }
          >
            {actionLoading ===
            "handover"
              ? "Processing Handover..."
              : "Handover Booking"}
          </button>
        )}

        {awaitingLicenceForHandover && (
          <p className="operator-muted">
            Verify the driving licence before handover.
          </p>
        )}

        {canReturn && (
          <button
            type="button"
            className="operator-primary-btn"
            disabled={
              !!actionLoading
            }
            onClick={() =>
              setShowReturn(true)
            }
          >
            Record Return
          </button>
        )}

        {shouldShowPaymentVerificationLink && (
          <Link
            className="operator-primary-btn"
            to={`/operator/payments?bookingId=${booking.id}`}
          >
            View Payment Verification
          </Link>
        )}

        {canEditDeadline && (
          <button
            type="button"
            className="operator-secondary-btn"
            disabled={
              !!actionLoading
            }
            onClick={() =>
              setShowPaymentDeadline(
                true
              )
            }
          >
            Edit Payment Deadline
          </button>
        )}

        {canCancel && (
          <button
            type="button"
            className="operator-danger-btn"
            disabled={
              !!actionLoading
            }
            onClick={() =>
              setShowCancel(true)
            }
          >
            Cancel This Booking
          </button>
        )}

        {!hasAnyAction && (
          <div className="operator-empty-state compact">
            No further action is
            available for this booking.
          </div>
        )}

      </div>

    </section>

  </aside>
</div>

      {showAlternative &&
        (booking.car ? (
          <OfferModal
            booking={booking}
            onClose={() =>
              setShowAlternative(false)
            }
            onDone={loadBooking}
          />
        ) : (
          <AlternativeModal
            booking={booking}
            onClose={() =>
              setShowAlternative(false)
            }
            onDone={loadBooking}
          />
        ))}

      {showReject && (
        <RejectBookingModal
          booking={booking}
          onClose={() =>
            setShowReject(false)
          }
          onDone={loadBooking}
        />
      )}

      {/* =====================================================
          Payment Deadline Modal
      ====================================================== */}
      {showPaymentDeadline && (
        <PaymentDeadlineModal
          booking={booking}
          onClose={() =>
            setShowPaymentDeadline(false)
          }
          onDone={loadBooking}
        />
      )}

      {/* =====================================================
          Cancellation Modal
      ====================================================== */}
      {showCancel && (
        <OperatorCancelDialog
          booking={booking}
          onClose={() =>
            setShowCancel(false)
          }
          onDone={loadBooking}
        />
      )}

      {showReturn && (
        <ReturnModal
          booking={booking}
          onClose={() =>
            setShowReturn(false)
          }
          onDone={loadBooking}
        />
      )}

    </div>
  );
}

function ReturnModal({
  booking,
  onClose,
  onDone,
}) {
  const [actualReturnedAt,
    setActualReturnedAt] =
    useState(
      formatDatetimeLocal(
        new Date()
      )
    );

  const [
    counterPaymentReceived,
    setCounterPaymentReceived,
  ] = useState(false);

  const [loading, setLoading] =
    useState(false);

  const scheduledReturn =
    booking.returnDate
      ? new Date(
          booking.returnDate
        )
      : null;

  const actualReturn =
    actualReturnedAt
      ? new Date(
          actualReturnedAt
        )
      : null;

  const lateMilliseconds =
    scheduledReturn &&
    actualReturn
      ? Math.max(
          0,
          actualReturn.getTime() -
            scheduledReturn.getTime()
        )
      : 0;

  const lateMinutes =
    Math.floor(
      lateMilliseconds /
        (60 * 1000)
    );

  const lateHours =
    lateMilliseconds > 0
      ? Math.ceil(
          lateMilliseconds /
            (60 * 60 * 1000)
        )
      : 0;

  const exactLateHours =
    Math.floor(
      lateMinutes / 60
    );

  const exactLateMinutes =
    lateMinutes % 60;

  const snapshotHourlyRateSen =
  Number(
    booking.pricingSnapshot
      ?.rateCard
      ?.hourlySen || 0
  );

const listingHourlyRate =
  Number(
    booking.listing
      ?.hourlyRate || 0
  );

const hourlyRate =
  snapshotHourlyRateSen > 0
    ? snapshotHourlyRateSen / 100
    : listingHourlyRate;

  const lateReturnCharge =
    Number(
      (
        lateHours *
        hourlyRate
      ).toFixed(2)
    );

  const isLate =
    lateHours > 0;

  const handleSubmit =
    async () => {
      if (!actualReturnedAt) {
        alert(
          "Please enter the actual return time."
        );

        return;
      }

      if (
        isLate &&
        !counterPaymentReceived
      ) {
        alert(
          "Please confirm that the late return charge has been paid at the counter."
        );

        return;
      }

      const confirmed =
        window.confirm(
          isLate
            ? `Complete this return and record ${formatOperatorMoney(
                lateReturnCharge
              )} as paid at the counter?`
            : "Complete this vehicle return?"
        );

      if (!confirmed) {
        return;
      }

      try {
        setLoading(true);

        await operatorService.returnBooking(
          booking.id,
          {
            actualReturnedAt,

            counterPaymentReceived:
              isLate
                ? counterPaymentReceived
                : false,
          }
        );

        await onDone();

        onClose();
      } catch (err) {
        alert(
          err.response?.data
            ?.message ||
            "Failed to complete vehicle return"
        );
      } finally {
        setLoading(false);
      }
    };

  return (
    <div className="operator-modal-backdrop">
      <div className="operator-modal">

        <div className="operator-card-head">
          <div>
            <h2>
              Record Vehicle Return
            </h2>

            <p>
              Record the actual return
              time for{" "}
              {booking.bookingCode}.
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={loading}
          >
            ×
          </button>
        </div>


        <div className="booking-clean-payment-lines">

          <InfoRow
            label="Scheduled Return"
            value={
              formatOperatorDateTime(
                booking.returnDate
              )
            }
          />

          <InfoRow
            label="Hourly Rate"
            value={
              hourlyRate > 0
                ? `${formatOperatorMoney(
                    hourlyRate
                  )} / hour`
                : "Not configured"
            }
          />

        </div>


        <label className="operator-field">
          Actual Return Time *

          <DateTimePicker
            value={
              actualReturnedAt
            }
            onChange={(e) =>
              setActualReturnedAt(
                e.target.value
              )
            }
          />
        </label>


        <div className="booking-clean-payment-lines">

          <InfoRow
            label="Late"
            value={
              isLate
                ? `${exactLateHours}h ${exactLateMinutes}m`
                : "No"
            }
          />

          <InfoRow
            label="Chargeable Hours"
            value={
              isLate
                ? `${lateHours} hour${
                    lateHours === 1
                      ? ""
                      : "s"
                  }`
                : "0 hours"
            }
          />

          <InfoRow
            label="Late Return Charge"
            value={
              formatOperatorMoney(
                lateReturnCharge
              )
            }
            strong
          />

          <InfoRow
            label="Payment Method"
            value={
              isLate
                ? "Pay at counter"
                : "-"
            }
          />

        </div>


        {isLate && (
          <div className="operator-field">
            <label>
              <input
                type="checkbox"
                checked={
                  counterPaymentReceived
                }
                onChange={(e) =>
                  setCounterPaymentReceived(
                    e.target.checked
                  )
                }
              />{" "}
              Late return charge
              received at counter
            </label>
          </div>
        )}


        {isLate && (
          <p className="booking-clean-muted">
            Any started late hour is
            charged as one full hour.
            This charge is collected at
            the counter and is not added
            to the BNPL payment balance.
          </p>
        )}


        <div className="operator-modal-actions">

          <button
            type="button"
            className="operator-secondary-btn"
            onClick={onClose}
            disabled={loading}
          >
            Cancel
          </button>

          <button
            type="button"
            className="operator-primary-btn"
            onClick={
              handleSubmit
            }
            disabled={
              loading ||
              (
                isLate &&
                (
                  hourlyRate <= 0 ||
                  !counterPaymentReceived
                )
              )
            }
          >
            {loading
              ? "Completing Return..."
              : "Confirm Return"}
          </button>

        </div>

      </div>
    </div>
  );
}

// One line for the Add-ons & requests list: whether the customer asked for an
// independent driver, and where that request stands.
function independentDriverText(info) {
  if (info?.current) {
    return `${info.current.name} (${info.current.bookingCode}, ${statusLabel(info.current.status)})`;
  }
  if (info?.requested) {
    if (info.requested.outcome === "UNAVAILABLE") return `${info.requested.name}: not available`;
    return `${info.requested.name}: sent when you accept`;
  }
  return "Not requested";
}

function InfoRow({
  label,
  value,
  strong,
}) {
  return (
    <div className="operator-info-row">
      <span>{label}</span>

      <strong
        className={
          strong ? "strong" : ""
        }
      >
        {value}
      </strong>
    </div>
  );
}

function AlternativeModal({
  booking,
  onClose,
  onDone,
}) {
  const [form, setForm] = useState({
    alternativeServiceName: "",
    alternativePrice:
      booking.totalAmount || "",
    alternativePickupDate:
      toDatetimeLocalValue(
        booking.pickupDate
      ),
    alternativeReturnDate:
      toDatetimeLocalValue(
        booking.returnDate
      ),
    reason: "",
  });

  const [loading, setLoading] =
    useState(false);

  const handleSubmit = async () => {
    if (
      !form.alternativeServiceName.trim() ||
      !form.reason.trim()
    ) {
      alert(
        "Alternative service name and reason are required."
      );
      return;
    }

    try {
      setLoading(true);

      await operatorService.suggestAlternative(
        booking.id,
        {
          alternativeServiceName:
            form.alternativeServiceName.trim(),

          alternativePrice:
            form.alternativePrice
              ? Number(
                  form.alternativePrice
                )
              : null,

          alternativePickupDate:
            form.alternativePickupDate ||
            null,

          alternativeReturnDate:
            form.alternativeReturnDate ||
            null,

          reason: form.reason.trim(),
        }
      );

      await onDone();
      onClose();
    } catch (err) {
      alert(
        err.response?.data?.message ||
          "Failed to suggest alternative"
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="operator-modal-backdrop">
      <div className="operator-modal">
        <div className="operator-card-head">
          <div>
            <h2>
              Suggest an Alternative
            </h2>

            <p>
              Suggest another vehicle or
              booking option to the customer.
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="operator-alternative-grid">

          <div className="operator-alt-card">
            <p>Original Booking</p>

            <strong>
              {booking.serviceName}
            </strong>

            <span>
              Pickup:{" "}
              {formatOperatorDateTime(
                booking.pickupDate
              )}
            </span>

            <span>
              Return:{" "}
              {formatOperatorDateTime(
                booking.returnDate
              )}
            </span>

            <strong>
              {formatOperatorMoney(
                booking.totalAmount
              )}
            </strong>
          </div>

          <div className="operator-alt-arrow">
            →
          </div>

          <div className="operator-alt-card">
            <p>Suggested Alternative</p>

            <input
              placeholder="Alternative vehicle / service"
              value={
                form.alternativeServiceName
              }
              onChange={(e) =>
                setForm({
                  ...form,
                  alternativeServiceName:
                    e.target.value,
                })
              }
            />

            <input
              type="number"
              min="0"
              step="0.01"
              placeholder="Alternative price"
              value={
                form.alternativePrice
              }
              onChange={(e) =>
                setForm({
                  ...form,
                  alternativePrice:
                    e.target.value,
                })
              }
            />

            <DateTimePicker
              value={
                form.alternativePickupDate
              }
              onChange={(e) =>
                setForm({
                  ...form,
                  alternativePickupDate:
                    e.target.value,
                })
              }
            />

            <DateTimePicker
              value={
                form.alternativeReturnDate
              }
              onChange={(e) =>
                setForm({
                  ...form,
                  alternativeReturnDate:
                    e.target.value,
                })
              }
            />
          </div>
        </div>

        <label className="operator-field">
          Reason for Suggestion *

          <textarea
            placeholder="Example: The selected vehicle is unavailable."
            value={form.reason}
            onChange={(e) =>
              setForm({
                ...form,
                reason: e.target.value,
              })
            }
          />
        </label>

        <div className="operator-modal-actions">
          <button
            type="button"
            className="operator-secondary-btn"
            onClick={onClose}
            disabled={loading}
          >
            Cancel
          </button>

          <button
            type="button"
            className="operator-primary-btn"
            onClick={handleSubmit}
            disabled={loading}
          >
            {loading
              ? "Sending..."
              : "Send Suggestion"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ===========================================================
// datetime-local helper
// ===========================================================
function toDatetimeLocalValue(value) {
  if (!value) {
    const defaultDate = new Date();

    defaultDate.setDate(
      defaultDate.getDate() + 3
    );

    defaultDate.setHours(
      23,
      59,
      0,
      0
    );

    return formatDatetimeLocal(
      defaultDate
    );
  }

  const date = new Date(value);

  if (
    Number.isNaN(date.getTime())
  ) {
    return "";
  }

  return formatDatetimeLocal(date);
}

function formatDatetimeLocal(date) {
  const pad = (number) =>
    String(number).padStart(2, "0");

  return `${date.getFullYear()}-${pad(
    date.getMonth() + 1
  )}-${pad(
    date.getDate()
  )}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function datetimeLocalToMalaysiaLocalString(
  value
) {
  if (!value) return null;

  return value;
}

// ===========================================================
// Payment Deadline Modal
// ===========================================================
function PaymentDeadlineModal({
  booking,
  onClose,
  onDone,
}) {
  const [
    paymentDeadline,
    setPaymentDeadline,
  ] = useState(
    toDatetimeLocalValue(
      booking.paymentDeadline
    )
  );

  const [method, setMethod] =
    useState("PENDING");

  const [loading, setLoading] =
    useState(false);

  const handleSubmit = async () => {
    if (!paymentDeadline) {
      alert(
        "Please select a payment deadline."
      );

      return;
    }

    try {
      setLoading(true);

      const paymentDeadlineValue =
        datetimeLocalToMalaysiaLocalString(
          paymentDeadline
        );

      if (!paymentDeadlineValue) {
        alert(
          "Invalid payment deadline."
        );

        return;
      }

      await operatorService.sendPaymentRequest(
        booking.id,
        {
          method,
          paymentDeadline:
            paymentDeadlineValue,
        }
      );

      await onDone();
      onClose();
    } catch (err) {
      alert(
        err.response?.data?.message ||
          "Failed to update payment deadline"
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="operator-modal-backdrop">
      <div className="operator-modal">
        <div className="operator-card-head">
          <div>
            <h2>
              Edit Payment Deadline
            </h2>

            <p>
              Update the payment deadline
              for this booking.
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <label className="operator-field">
          Payment Method

          <select
            value={method}
            onChange={(e) =>
              setMethod(
                e.target.value
              )
            }
          >
            <option value="PENDING">
              Any Supported Method
            </option>

            <option value="STRIPE">
              Stripe
            </option>

            <option value="DUITNOW">
              DuitNow
            </option>

            <option value="SPAY">
              SPay
            </option>

            <option value="BANK_TRANSFER">
              Bank Transfer
            </option>
          </select>
        </label>

        <label className="operator-field">
          Payment Deadline

          <DateTimePicker
            value={paymentDeadline}
            onChange={(e) =>
              setPaymentDeadline(
                e.target.value
              )
            }
          />
        </label>

        <div className="operator-modal-actions">
          <button
            type="button"
            className="operator-secondary-btn"
            onClick={onClose}
          >
            Cancel
          </button>

          <button
            type="button"
            className="operator-primary-btn"
            onClick={handleSubmit}
            disabled={loading}
          >
            {loading
              ? "Saving..."
              : "Save Payment Deadline"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ===========================================================
// Needs your attention
//
// What on this booking is waiting for the operator, most urgent first.
// Only things the operator must do; anything waiting on the customer
// shows in its own section instead.
// ===========================================================
const HOUR_MS = 60 * 60 * 1000;

function buildAttentionItems({
  booking,
  bookingStatus,
  canAcceptReject,
  canQuoteLocationCharge,
  responseDueAt,
  shouldShowPaymentVerificationLink,
  licenceStatus,
  permitRequired,
}) {
  const now = Date.now();
  const items = [];

  if (canAcceptReject) {
    const dueMs = responseDueAt ? new Date(responseDueAt).getTime() : null;
    const autoReject = booking.car?.autoRejectOnTimeout !== false;
    items.push({
      key: "respond",
      tone: dueMs && dueMs - now < HOUR_MS ? "danger" : "warning",
      title: "Respond to this booking request",
      detail: [
        responseDueAt
          ? `Reply by ${formatOperatorDateTime(responseDueAt)}.${
              autoReject ? " If you don't, it is rejected automatically." : ""
            }`
          : null,
        canQuoteLocationCharge
          ? "The customer asked for their own pickup or drop-off place."
          : null,
      ]
        .filter(Boolean)
        .join(" "),
      actionLabel: "Accept or reject",
      targetId: "booking-actions",
    });
  }

  if (shouldShowPaymentVerificationLink) {
    items.push({
      key: "receipt",
      tone: "warning",
      title: "Check the customer's payment receipt",
      detail: "Confirm the DuitNow payment so the booking can move on.",
      actionLabel: "Verify payment",
      to: `/operator/payments?bookingId=${booking.id}`,
    });
  }

  if (String(licenceStatus).toUpperCase() === "UNDER_REVIEW") {
    items.push({
      key: "licence",
      tone: "warning",
      title: "Review the driving licence",
      detail: "The car can't be handed over until the licence is approved.",
      actionLabel: "Review licence",
      targetId: "booking-documents",
    });
  }

  if (permitRequired && booking.permit?.status === "UNDER_REVIEW") {
    items.push({
      key: "permit",
      tone: "warning",
      title: "Review the international driving permit",
      detail: "The car can't be handed over until the permit is approved.",
      actionLabel: "Review permit",
      targetId: "booking-documents",
    });
  }

  (booking.refunds || []).forEach((refund) => {
    const status = String(refund.status || "").toUpperCase();
    const isCard = refund.method === "STRIPE";

    if (!isCard && status === "PENDING") {
      const overdue = refund.dueAt && new Date(refund.dueAt).getTime() < now;
      items.push({
        key: `refund-${refund.id}`,
        tone: overdue ? "danger" : "warning",
        title: overdue ? "The DuitNow refund is overdue" : "Send the DuitNow refund",
        detail: refund.dueAt
          ? `Due by ${formatOperatorDateTime(refund.dueAt)}. Record the transfer reference once it is sent.`
          : "Record the transfer reference once it is sent.",
        actionLabel: "Go to refund",
        targetId: "booking-refund",
      });
    }

    if (isCard && status === "FAILED") {
      items.push({
        key: `refund-${refund.id}`,
        tone: "danger",
        title: "The card refund failed",
        detail: "Retry it so the customer gets their money back.",
        actionLabel: "Go to refund",
        targetId: "booking-refund",
      });
    }
  });

  if (bookingStatus === "READY_FOR_PICKUP" && booking.pickupDate) {
    const pickupMs = new Date(booking.pickupDate).getTime();
    if (pickupMs - now < 24 * HOUR_MS) {
      items.push({
        key: "handover",
        tone: pickupMs < now ? "danger" : "warning",
        title: pickupMs < now ? "Pickup time has passed" : "Pickup is within 24 hours",
        detail: `Pickup at ${formatOperatorDateTime(booking.pickupDate)}. Do the counter check, then mark the car as handed over.`,
        actionLabel: "Go to handover",
        targetId: "booking-actions",
      });
    }
  }

  if (
    bookingStatus === "IN_PROGRESS" &&
    booking.returnDate &&
    new Date(booking.returnDate).getTime() < now
  ) {
    items.push({
      key: "return",
      tone: "danger",
      title: "The car is past its return time",
      detail: `It was due back at ${formatOperatorDateTime(booking.returnDate)}. Record the return when the car is back.`,
      actionLabel: "Record return",
      targetId: "booking-actions",
    });
  }

  // Most urgent first.
  return items.sort(
    (a, b) => (a.tone === "danger" ? 0 : 1) - (b.tone === "danger" ? 0 : 1)
  );
}

// Accept and reject errors, by code (never by message text).
function acceptErrorText(err) {
  const data = err.response?.data || {};
  if (data.code === "STOCK_UNAVAILABLE") {
    const dates = (data.details?.dates || []).map((plain) =>
      new Intl.DateTimeFormat("en-MY", { day: "numeric", month: "short", timeZone: "UTC" }).format(
        new Date(`${plain}T00:00:00Z`)
      )
    );
    return `This car is no longer free on ${
      dates.length ? dates.join(", ") : "some of the booked dates"
    }. Suggest another car or reject the request.`;
  }
  if (data.code === "BOOKING_NOT_PENDING") {
    return "This request is no longer waiting for you. Refresh the page to see its current status.";
  }
  return data.message || "Booking action failed";
}
