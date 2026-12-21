import { notFound } from "next/navigation";
import { HoloArLab } from "@/components/cards/premium3d/holowish/HoloArLab";

/** HW5 HoloWish AR lab: the AR scene over a stand-in room, and the iPhone dock-preview export (development only, like /lab/ar). 404 in production unless ENABLE_LAB=1. */
export const instant = false;

export default function HoloArLabPage() {
  if (process.env.NODE_ENV === "production" && process.env.ENABLE_LAB !== "1") notFound();
  return <HoloArLab />;
}
