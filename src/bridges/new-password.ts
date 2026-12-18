export class NewPasswordBridge {
  async execute({
    password,
    nonce,
    currentPassword,
  }: {
    password: string;
    nonce?: string;
    currentPassword?: string;
  }) {
    const response = await fetch("/api/v1/auth/new-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        password,
        ...(nonce ? { nonce } : {}),
        ...(currentPassword ? { currentPassword } : {}),
      }),
    });

    const { response: jsonResponse } = await response.json();

    return jsonResponse;
  }
}
