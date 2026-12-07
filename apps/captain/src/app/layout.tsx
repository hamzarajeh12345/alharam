import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "الهرم | لوحة الكابتن",
  description: "إدارة رصيد وطلبات كابتن الهرم"
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ar" dir="rtl">
      <body>{children}</body>
    </html>
  );
}
