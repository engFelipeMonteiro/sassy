import { loadStripe } from '@stripe/stripe-js';
import Stripe from 'stripe';


export default class PaymentService {
  private stripe: Stripe;

  constructor(stripe: Stripe) {
    this.stripe = stripe;
  }

  /**
   * All inputs here are server-derived: the price is re-fetched from Stripe,
   * the plan comes from the product, the org and customer from the session.
   */
  async createCheckoutSession(params: {
    price: Stripe.Price;
    plan: string;
    orgId: string;
    customerId: string;
    origin: string;
    freeTrialDays?: number;
  }): Promise<Stripe.Checkout.Session> {
    const { price, plan, orgId, customerId, origin, freeTrialDays } = params;

    const sessionData: Stripe.Checkout.SessionCreateParams = {
      mode: 'subscription',
      customer: customerId,
      client_reference_id: orgId,
      line_items: [{ price: price.id, quantity: 1 }],
      success_url: `${origin}/payments?status=success`,
      cancel_url: `${origin}/payments?status=cancel`,
      metadata: { orgId, plan },
      subscription_data: {
        metadata: { orgId, plan },
        ...(freeTrialDays ? { trial_period_days: freeTrialDays } : {}),
      },
    };

    return await this.stripe.checkout.sessions.create(sessionData);
  }

  async getActiveRecurringPrice(priceId: string): Promise<Stripe.Price | null> {
    try {
      const price = await this.stripe.prices.retrieve(priceId, { expand: ['product'] });
      if (!price.active || !price.recurring) return null;
      return price;
    } catch {
      return null;
    }
  }

  async getSubscription(subscriptionId: string): Promise<Stripe.Subscription> {
    return this.stripe.subscriptions.retrieve(subscriptionId, { expand: ['items.data.price.product'] });
  }

  async createCustomer(orgId: string, orgName: string, email?: string): Promise<Stripe.Customer> {
    return this.stripe.customers.create(
      { name: orgName, email, metadata: { orgId } },
      { idempotencyKey: `org-customer-${orgId}` }
    );
  }

  async listActivePrices(): Promise<Stripe.Price[]> {
    const prices = await this.stripe.prices.list({ active: true, expand: ['data.product'] });
    return prices.data;
  }

  constructWebhookEvent(rawBody: string | Buffer, sig: string | string[], secret: string): Stripe.Event {
    return this.stripe.webhooks.constructEvent(rawBody, sig, secret);
  }

  async createBillingPortalSession(customerId: string): Promise<Stripe.BillingPortal.Session> {
    return await this.stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${process.env.NEXT_PUBLIC_PROJECT_URL}/dashboard/subscription`,
    });
  }

  static redirectToCheckout(sessionId: string): void {
    loadStripe(process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY!).then((clientStripe) => {
      clientStripe?.redirectToCheckout({ sessionId });
    });
  }
}
