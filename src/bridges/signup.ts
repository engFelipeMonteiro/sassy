export class SignUpBridge {
  async execute({
    email,
    password,
    termsAccepted,
  }: {
    email: string;
    password: string;
    termsAccepted: boolean;
  }) {
    const response = await fetch("/api/v1/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        termsAccepted,
      }),
    });

    const { response: jsonResponse } = await response.json();

    return jsonResponse;
  }
}
