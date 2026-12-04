import { Tag } from "antd";
import youtubeFallbackIcon from "../assets/youtube.svg";
import { PLATFORM_LABEL } from "../constant/platformDisplayConstants";
import type { Platform } from "../types/room";

const PLATFORM_STYLE: Record<
  Platform,
  {
    color: string;
    bg: string;
    icon: string;
    fallbackIcon?: string;
  }
> = {
  douyu: {
    color: "#ff5d23",
    bg: "#fff2e9",
    icon: "https://www.douyu.com/favicon.ico",
  },
  huya: {
    color: "#b85400",
    bg: "#fff3d8",
    icon: "https://www.huya.com/favicon.ico",
  },
  youtube: {
    color: "#ff0000",
    bg: "rgba(255,0,0,0.08)",
    icon: youtubeFallbackIcon,
  },
  xiaohongshu: {
    color: "#ff2442",
    bg: "rgba(255,36,66,0.1)",
    icon: "https://www.xiaohongshu.com/favicon.ico",
  },
  bilibili: {
    color: "#fb7299",
    bg: "#e6f7ff",
    icon: "https://www.bilibili.com/favicon.ico",
  },
  douyin: {
    color: "#161823",
    bg: "rgba(22,24,35,0.06)",
    icon: "https://www.douyin.com/favicon.ico",
  },
};

export function PlatformIcon({
  platform,
  size = 16,
}: {
  platform: Platform;
  size?: number;
}) {
  const style = PLATFORM_STYLE[platform];
  return (
    <img
      className="lr-platform-icon"
      src={style.icon}
      alt={`${PLATFORM_LABEL[platform]}图标`}
      width={size}
      height={size}
      onError={({ currentTarget }) => {
        if (
          style.fallbackIcon &&
          currentTarget.getAttribute("src") === style.icon
        ) {
          currentTarget.src = style.fallbackIcon;
        }
      }}
    />
  );
}

export function PlatformLogoTag({ platform }: { platform: Platform }) {
  const style = PLATFORM_STYLE[platform];
  return (
    <Tag
      className="lr-platform-logo-tag"
      style={{
        background: style.bg,
        borderColor: "transparent",
      }}
    >
      <PlatformIcon platform={platform} size={16} />
    </Tag>
  );
}
