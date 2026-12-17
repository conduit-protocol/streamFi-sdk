import { useState } from "react";
import { useCreateStream } from "@streamfi/react";
import { MIN_STREAM_DURATION_SECONDS } from "@conduit-protocol/sdk";
import "./CreateStreamForm.css";

interface CreateStreamFormProps {
  onSuccess?: () => void;
}

/**
 * Form to create a new stream using the useCreateStream hook.
 */
export default function CreateStreamForm({ onSuccess }: CreateStreamFormProps) {
  const { createStream, loading, error } = useCreateStream();

  const [formData, setFormData] = useState({
    recipient: "",
    token: "native",
    depositAmount: "",
    durationDays: "30",
    clawbackEnabled: false,
  });
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>,
  ) => {
    const { name, value, type } = e.target;
    setFieldErrors((prev) => {
      if (!prev[name]) return prev;
      const next = { ...prev };
      delete next[name];
      return next;
    });
    setFormData((prev) => ({
      ...prev,
      [name]:
        type === "checkbox" ? (e.target as HTMLInputElement).checked : value,
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    const errors: Record<string, string> = {};
    const durationDays = Number(formData.durationDays);
    if (!/^G[A-Z2-7]{55}$/.test(formData.recipient.trim()))
      errors.recipient =
        "Enter a valid Stellar account address (56 characters beginning with G).";
    const amount = Number(formData.depositAmount);
    if (!Number.isFinite(amount) || amount <= 0)
      errors.depositAmount = "Deposit amount must be greater than zero.";
    if (
      !Number.isFinite(durationDays) ||
      durationDays <= 0 ||
      durationDays * 86400 < MIN_STREAM_DURATION_SECONDS
    )
      errors.durationDays = `Duration must be at least ${Math.ceil(MIN_STREAM_DURATION_SECONDS / 86400)} day.`;
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    const durationSeconds = durationDays * 86400;

    try {
      await createStream({
        recipient: formData.recipient,
        token: formData.token as
          "native" | { address: string; decimals: number; code: string },
        depositAmount: formData.depositAmount,
        durationSeconds,
        clawbackEnabled: formData.clawbackEnabled,
      });

      alert("✅ Stream created successfully!");
      setFormData({
        recipient: "",
        token: "native",
        depositAmount: "",
        durationDays: "30",
        clawbackEnabled: false,
      });
      onSuccess?.();
    } catch (err) {
      // Error is already in the hook's error state
      console.error("Failed to create stream:", err);
    }
  };

  return (
    <form className="create-stream-form" onSubmit={handleSubmit}>
      <div className="form-group">
        <label htmlFor="recipient">Recipient Address *</label>
        <input
          id="recipient"
          type="text"
          name="recipient"
          value={formData.recipient}
          onChange={handleChange}
          placeholder="G... (Stellar address)"
          disabled={loading}
          className="input-field"
          required
          aria-invalid={Boolean(fieldErrors.recipient)}
          aria-describedby={
            fieldErrors.recipient ? "recipient-error" : undefined
          }
        />
        <small>The account that will receive the stream</small>
        {fieldErrors.recipient && (
          <p id="recipient-error" className="field-error" role="alert">
            {fieldErrors.recipient}
          </p>
        )}
      </div>

      <div className="form-group">
        <label htmlFor="token">Token *</label>
        <select
          id="token"
          name="token"
          value={formData.token}
          onChange={handleChange}
          disabled={loading}
          className="input-field"
        >
          <option value="native">XLM (native)</option>
        </select>
      </div>

      <div className="form-group">
        <label htmlFor="depositAmount">Deposit Amount *</label>
        <input
          id="depositAmount"
          type="number"
          name="depositAmount"
          value={formData.depositAmount}
          onChange={handleChange}
          placeholder="100"
          step="0.01"
          min="0"
          disabled={loading}
          className="input-field"
          required
          aria-invalid={Boolean(fieldErrors.depositAmount)}
          aria-describedby={
            fieldErrors.depositAmount ? "deposit-error" : undefined
          }
        />
        <small>Total amount to stream (in XLM)</small>
        {fieldErrors.depositAmount && (
          <p id="deposit-error" className="field-error" role="alert">
            {fieldErrors.depositAmount}
          </p>
        )}
      </div>

      <div className="form-group">
        <label htmlFor="durationDays">Duration (days) *</label>
        <input
          id="durationDays"
          type="number"
          name="durationDays"
          value={formData.durationDays}
          onChange={handleChange}
          placeholder="30"
          min="1"
          disabled={loading}
          className="input-field"
          required
          aria-invalid={Boolean(fieldErrors.durationDays)}
          aria-describedby={
            fieldErrors.durationDays ? "duration-error" : undefined
          }
        />
        <small>Stream duration in days (minimum ~1 hour)</small>
        {fieldErrors.durationDays && (
          <p id="duration-error" className="field-error" role="alert">
            {fieldErrors.durationDays}
          </p>
        )}
      </div>

      <div className="form-group form-group--checkbox">
        <label htmlFor="clawbackEnabled">
          <input
            id="clawbackEnabled"
            type="checkbox"
            name="clawbackEnabled"
            checked={formData.clawbackEnabled}
            onChange={handleChange}
            disabled={loading}
          />
          <span>Enable clawback</span>
        </label>
        <small>Allow cancelling and reclaiming unvested tokens</small>
      </div>

      {error && (
        <div className="error-box">
          <strong>Error:</strong> {error.message}
        </div>
      )}

      <button
        type="submit"
        disabled={loading}
        className="btn btn-primary btn-block"
      >
        {loading ? "Creating..." : "Create Stream"}
      </button>
    </form>
  );
}
